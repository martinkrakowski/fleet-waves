/**
 * FileOrchestratorTickJournalAdapter implements OrchestratorTickJournalPort as
 * one append-only JSON-lines file per UTC day under
 * `<stateDir>/orchestrator-ticks/`. The journal directory is private (0700),
 * day files are private (0600), and neither a symlinked directory nor a
 * symlinked day file is followed.
 *
 * A record is copied and validated before any filesystem work. The copy is
 * bounded, has a closed key set and is checked against the shared secret-shape
 * registry. Appends run under the shared file-store lock in the journal
 * directory: the size check, the repair of a torn tail and one O_APPEND write
 * of the complete line happen in one locked round, then the file (and, for a
 * new day file, the directory) is synced. A crash can leave only an
 * unterminated final line; the next append to that file truncates it away, and
 * the first append of a new day does the same for the newest older day file,
 * so it never becomes a record.
 *
 * Reads are strict: an absent directory is an empty journal, but unreadable,
 * foreign, oversized or unknown-version content makes `list` and `get` reject
 * with `OrchestratorTickJournalUnreadableError`, never an empty result. The one
 * exception is the unterminated final line of any day file (an append that
 * was never confirmed, for example a crash in the middle of an append), which
 * is skipped and counted. A stored record that a later, stricter credential
 * pattern matches is returned with each matching text replaced by a fixed
 * marker and counted, so it never makes the journal unreadable. A limit above the
 * journal's maximum, or a page above its byte budget, is refused with
 * `OrchestratorTickJournalLimitError`, never cut silently.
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
  OrchestratorTickListRead,
  OrchestratorTickRead,
  OrchestratorTickRecord,
} from '../../application/ports/out/OrchestratorTickJournalPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { withFileLock } from './file-store.js';

export const ORCHESTRATOR_TICK_DIRECTORY_NAME = 'orchestrator-ticks';
export const ORCHESTRATOR_TICK_REASONING_MAX_BYTES = 65_536;
export const ORCHESTRATOR_TICK_STRING_MAX_BYTES = 65_536;
export const ORCHESTRATOR_TICK_COLLECTION_MAX = 50;
/** Large enough for the snapshot source, which asks for 4096 records and treats a full page as unavailable. */
export const ORCHESTRATOR_TICK_LIST_MAX = 4_096;
export const ORCHESTRATOR_TICK_KEEP_DAYS = 7;
export const ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES = 67_108_864;
export const ORCHESTRATOR_TICK_MEMORY_MAX_BYTES = 16_777_216;

const TICK_ID_PATTERN = /^tick-[0-9A-Z]{26}$/;
const DAY_FILE_PATTERN = /^ticks-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const LINE_FEED = 0x0a;
/**
 * Strict UTF-8: damaged bytes refuse the line instead of becoming U+FFFD. The BOM is kept, not
 * swallowed, so a line that starts with one is malformed JSON and rejects too.
 */
const LINE_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const LOCK_FILE_NAME = 'ticks.lock';
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const TAIL_SCAN_BLOCK_BYTES = 65_536;
const MILLISECONDS_PER_DAY = 86_400_000;
const MIN_JOURNAL_YEAR = 1_000;
const MAX_JOURNAL_YEAR = 9_999;
export const ORCHESTRATOR_TICK_RECORD_MAX_BYTES = 33_554_432;
export const ORCHESTRATOR_TICK_LIST_OUTPUT_MAX_BYTES = 67_108_864;
/** A scan reads at most this many day files; more is refused, not partly read. */
export const ORCHESTRATOR_TICK_SCAN_MAX_FILES = 400;
const MAX_LOCK_TIMEOUT_MS = 600_000;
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
  /** The bytes the record occupies in the journal: its stored line plus the terminating line feed. */
  readonly storedBytes: number;
  /** True when a stored text was replaced by the marker on read. */
  readonly redacted?: boolean;
}

/** Receives the entries of one day file at a time, newest file first. */
interface JournalSink {
  entry(entry: JournalEntry): void;
  /** Called after the last entry of a day file (once for the in-memory store). */
  fileEnd(): void;
  /** Whether the file of this UTC day (null for memory) need not be read. */
  skipsDay(day: string | null): boolean;
}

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
  /** How long an append waits for the journal lock. Defaults to 2000 ms. */
  readonly lockTimeoutMs?: number;
  /** Lock probes (pid, host, boot) for a host whose holders cannot be probed the usual way. */
  readonly lockProbes?: Pick<
    NonNullable<Parameters<typeof withFileLock>[2]>,
    'isPidAlive' | 'hostTag' | 'readBootId' | 'bootStartMs'
  >;
  /** Byte budget of one day file; defaults to the module constant. */
  readonly dayFileMaxBytes?: number;
  /** Byte budget of one listed page; defaults to the module constant. */
  readonly listOutputMaxBytes?: number;
}

/** Whether this host can safely address persistent journal children by directory inode. */
export function supportsPersistentOrchestratorTickJournal(): boolean {
  return DESCRIPTOR_PATHS_SUPPORTED;
}

export interface OrchestratorTickListDiagnostics extends OrchestratorTickListRead {
  /** Returned records that had a credential-shaped text replaced by the marker. */
  readonly redactedRecords: number;
}

/** Replaces a stored text that a credential pattern matches when the record is read back. */
export const ORCHESTRATOR_TICK_REDACTION_MARKER = '[withheld: credential-shaped text]';

/** Raised when the journal exists but cannot be read without following a link. */
export class OrchestratorTickJournalUnreadableError extends Error {
  constructor() {
    super('The orchestrator tick journal is unreadable.');
    this.name = 'OrchestratorTickJournalUnreadableError';
  }
}

export type OrchestratorTickJournalLimitReason =
  | 'limit-invalid'
  | 'limit-too-large'
  | 'output-too-large'
  | 'scan-too-large';

/** Raised when a list limit or page size is outside what the journal returns without cutting. */
export class OrchestratorTickJournalLimitError extends Error {
  readonly reason: OrchestratorTickJournalLimitReason;
  constructor(reason: OrchestratorTickJournalLimitReason) {
    super(`The orchestrator tick journal refused the list: ${reason}.`);
    this.name = 'OrchestratorTickJournalLimitError';
    this.reason = reason;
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
    return matchesCredentialShape(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsCredentialShape(item));
  }
  if (isRecord(value)) {
    return Object.values(value).some((item) => containsCredentialShape(item));
  }
  return false;
}

function validateRecord(
  input: unknown,
  isProxy: IsProxy,
  allowCredentialShape = false,
): ValidatedRecord {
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
  if (!allowCredentialShape && containsCredentialShape(value)) {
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

function matchesCredentialShape(text: string): boolean {
  return LANE_DIFF_SECRET_PATTERNS.some((pattern) => {
    const scanned =
      pattern.name === 'aws-access-key'
        ? text.replace(DOCUMENTED_AWS_EXAMPLE_PATTERN, ' ')
        : text;
    return pattern.regex.test(scanned);
  });
}

/** A copy of `value` with every matching text replaced by the marker; `hit` is set when any was. */
function withheldCopy(value: unknown, hit: { found: boolean }): unknown {
  if (typeof value === 'string') {
    if (matchesCredentialShape(value)) {
      hit.found = true;
      return ORCHESTRATOR_TICK_REDACTION_MARKER;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => withheldCopy(item, hit));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withheldCopy(item, hit)]),
    );
  }
  return value;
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

/** A limit is a non-negative integer no larger than the journal's maximum; anything else is refused, never cut. */
function checkedLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0) {
    throw new OrchestratorTickJournalLimitError('limit-invalid');
  }
  if (limit > ORCHESTRATOR_TICK_LIST_MAX) {
    throw new OrchestratorTickJournalLimitError('limit-too-large');
  }
  return limit;
}

/** A numeric option must be finite and whole, within `min`..`max`; anything else refuses construction. */
function wholeOption(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`The tick journal option ${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/** An independent, frozen copy of a stored record, so no caller shares or changes stored state. */
function frozenCopy(record: OrchestratorTickRecord): OrchestratorTickRecord {
  return deepFreeze(structuredClone(record));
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
  private readonly lockTimeoutMs: number;
  private readonly lockProbes: FileOrchestratorTickJournalAdapterOptions['lockProbes'];
  private readonly dayFileMaxBytes: number;
  private readonly listOutputMaxBytes: number;
  private readonly memory: JournalEntry[] = [];
  private memoryBytes = 0;

  constructor(options: FileOrchestratorTickJournalAdapterOptions = {}) {
    const stateDir = options.stateDir?.trim();
    this.directory =
      stateDir === undefined || stateDir.length === 0
        ? null
        : join(stateDir, ORCHESTRATOR_TICK_DIRECTORY_NAME);
    this.isProxy = options.isProxy ?? types.isProxy;
    this.lockTimeoutMs = wholeOption(
      'lockTimeoutMs',
      options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
      1,
      MAX_LOCK_TIMEOUT_MS,
    );
    this.lockProbes = options.lockProbes;
    // A day file must hold one maximal record and its line feed, or a valid record could never be appended.
    this.dayFileMaxBytes = wholeOption(
      'dayFileMaxBytes',
      options.dayFileMaxBytes ?? ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES,
      ORCHESTRATOR_TICK_RECORD_MAX_BYTES + 1,
      ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES,
    );
    // A page must hold one maximal record, so `limit: 1` always makes progress.
    this.listOutputMaxBytes = wholeOption(
      'listOutputMaxBytes',
      options.listOutputMaxBytes ?? ORCHESTRATOR_TICK_LIST_OUTPUT_MAX_BYTES,
      ORCHESTRATOR_TICK_RECORD_MAX_BYTES + 1,
      ORCHESTRATOR_TICK_LIST_OUTPUT_MAX_BYTES,
    );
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
        const storedBytes = Buffer.byteLength(validated.serialized, 'utf8') + 1;
        if (
          this.memoryBytes + storedBytes >
          ORCHESTRATOR_TICK_MEMORY_MAX_BYTES
        ) {
          return { ok: false, reason: 'io' };
        }
        this.memory.push({
          record: frozenCopy(validated.record),
          storedBytes,
        });
        this.memoryBytes += storedBytes;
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
    const limit = checkedLimit(query.limit);
    try {
      const hasSince = query.since !== undefined;
      const since = hasSince ? parseTimestamp(query.since) : null;
      const sinceDay = since === null ? null : utcDay(since);
      const include = (record: OrchestratorTickRecord): boolean =>
        !hasSince || (since !== null && Date.parse(record.startedAt) >= since);
      // The page is chosen newest first: a day file holds only its own UTC day, so once the page is full
      // (or a file is older than `since`) no older file can contribute and it is never read.
      const page: JournalEntry[] = [];
      let pageBytes = 0;
      let fromFile: JournalEntry[] = [];
      const skippedMalformedLines = await this.scanJournal({
        skipsDay: (day) =>
          limit === 0 ||
          page.length >= limit ||
          (day !== null && sinceDay !== null && day < sinceDay),
        entry: (entry) => {
          if (!include(entry.record)) {
            return;
          }
          insertNewest(fromFile, entry);
          if (fromFile.length > limit - page.length) {
            fromFile.pop();
          }
        },
        fileEnd: () => {
          page.push(...fromFile);
          pageBytes += fromFile.reduce((sum, entry) => sum + entry.storedBytes, 0);
          fromFile = [];
          if (pageBytes > this.listOutputMaxBytes) {
            // The records of the page itself are too big: refuse it rather than cut it.
            throw new OrchestratorTickJournalLimitError('output-too-large');
          }
        },
      });
      return {
        records: page.map((candidate) => frozenCopy(candidate.record)),
        skippedMalformedLines,
        redactedRecords: page.filter((candidate) => candidate.redacted === true).length,
      };
    } catch (error: unknown) {
      if (
        error instanceof OrchestratorTickJournalUnreadableError ||
        error instanceof OrchestratorTickJournalLimitError
      ) {
        throw error;
      }
      throw new OrchestratorTickJournalUnreadableError();
    }
  }

  async get(tickId: string): Promise<OrchestratorTickRecord | null> {
    return (await this.getWithDiagnostics(tickId)).record;
  }

  async getWithDiagnostics(tickId: string): Promise<OrchestratorTickRead> {
    if (!isTickId(tickId)) {
      return { record: null, skippedMalformedLines: 0 };
    }
    try {
      const found: { value: JournalEntry | null } = { value: null };
      const skippedMalformedLines = await this.scanJournal({
        // Newest day file first: the first file that holds the id holds its newest record.
        skipsDay: () => found.value !== null,
        entry: (entry) => {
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
        },
        fileEnd: () => undefined,
      });
      const record = found.value === null ? null : frozenCopy(found.value.record);
      return { record, skippedMalformedLines };
    } catch (error: unknown) {
      if (
        error instanceof OrchestratorTickJournalUnreadableError ||
        error instanceof OrchestratorTickJournalLimitError
      ) {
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
      const lockPath = descriptorPath(directoryHandle, LOCK_FILE_NAME);
      // The lock helper would follow a link at the lock path: refuse one before it is opened.
      await this.requireRegularOrAbsent(lockPath);
      await withFileLock(
        lockPath,
        () => this.appendLocked(directoryHandle, serialized, day),
        { timeoutMs: this.lockTimeoutMs, ...this.lockProbes },
      );
    } finally {
      await directoryHandle.close();
    }
  }

  /** One locked round: open, check, repair a torn tail, check the byte budget, write, sync. */
  private async appendLocked(
    directoryHandle: FileHandle,
    serialized: string,
    day: string,
  ): Promise<void> {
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
      const size = await this.dropTornTail(handle, stat.size);
      const payload = Buffer.from(`${serialized}\n`, 'utf8');
      if (size + payload.byteLength > this.dayFileMaxBytes) {
        throw new Error('The tick journal day file reached its byte budget.');
      }
      const written = await handle.write(payload);
      if (written.bytesWritten !== payload.byteLength) {
        throw new Error('The tick journal append was incomplete.');
      }
      await handle.sync();
      if (size === 0) {
        // A new directory entry is durable only once the directory itself is synced.
        await directoryHandle.sync();
        await this.repairOlderDayFile(directoryHandle, day);
      }
    } finally {
      await handle.close();
    }
  }

  /**
   * The first append of a new day closes the newest older day file the same
   * way: an unterminated final line there is an append that was never
   * confirmed. Best effort and under the journal lock: a failure leaves that
   * file as it was, and reads still skip (or refuse) it on their own terms.
   */
  private async repairOlderDayFile(
    directoryHandle: FileHandle,
    day: string,
  ): Promise<void> {
    try {
      const older = (await this.dayFileNames(directoryHandle)).find(
        (name) => (dayFromFileName(name) ?? '') < day && dayFromFileName(name) !== null,
      );
      if (older === undefined) {
        return;
      }
      const handle = await fs.open(
        descriptorPath(directoryHandle, older),
        fsConstants.O_RDWR | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      try {
        if ((await handle.stat()).isFile()) {
          await this.dropTornTail(handle, (await handle.stat()).size);
          await handle.sync();
        }
      } finally {
        await handle.close();
      }
    } catch {
      // Best effort: the older file keeps its unterminated line, which reads skip.
    }
  }

  /**
   * Removes an unterminated final line (a crash in the middle of an earlier
   * append) by truncating the file back to its last line feed, so the new
   * record starts on a clean line and the torn bytes never read back as a
   * record. Runs only under the journal lock. A tail longer than one record
   * cannot be a torn append and is refused instead of being cut. Returns the
   * file size after the repair.
   */
  private async dropTornTail(handle: FileHandle, size: number): Promise<number> {
    if (size === 0) {
      return 0;
    }
    const block = Buffer.alloc(TAIL_SCAN_BLOCK_BYTES);
    let end = size;
    while (end > 0) {
      const start = Math.max(0, end - TAIL_SCAN_BLOCK_BYTES);
      const read = await handle.read(block, 0, end - start, start);
      const index = block.subarray(0, read.bytesRead).lastIndexOf(LINE_FEED);
      if (index !== -1) {
        const keep = start + index + 1;
        if (keep < size) {
          await handle.truncate(keep);
        }
        return keep;
      }
      end = start;
      if (size - end > ORCHESTRATOR_TICK_RECORD_MAX_BYTES + 1) {
        throw new Error('The tick journal day file ends in more than a torn record.');
      }
    }
    // No line feed at all: only a first, torn line.
    await handle.truncate(0);
    return 0;
  }

  private async requireRegularOrAbsent(path: string): Promise<void> {
    try {
      const stat = await fs.lstat(path);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('The tick journal lock path is not a regular file.');
      }
    } catch (error: unknown) {
      if (errorCode(error) !== 'ENOENT') {
        throw error;
      }
    }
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

  private async scanJournal(sink: JournalSink): Promise<number> {
    if (this.directory === null) {
      for (const entry of [...this.memory]) {
        sink.entry(entry);
      }
      sink.fileEnd();
      return 0;
    }
    const directoryHandle = await this.openExistingDirectory();
    if (directoryHandle === null) {
      return 0;
    }
    try {
      const names = await this.dayFileNames(directoryHandle);
      if (names.length > ORCHESTRATOR_TICK_SCAN_MAX_FILES) {
        throw new OrchestratorTickJournalLimitError('scan-too-large');
      }
      let skippedMalformedLines = 0;
      for (const name of names) {
        const day = dayFromFileName(name);
        if (day === null || sink.skipsDay(day)) {
          break;
        }
        skippedMalformedLines += await this.scanDayFile(
          descriptorPath(directoryHandle, name),
          day,
          sink,
        );
        sink.fileEnd();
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
   * Yields each line with whether the writer terminated it. A line over the
   * record limit is yielded as `null` bytes and its remainder is skipped
   * without being retained, so at most one record's bytes are ever held.
   */
  private async *boundedLines(
    stream: Readable,
  ): AsyncGenerator<{ readonly line: Buffer | null; readonly terminated: boolean }> {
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
        yield {
          line: overflow ? null : Buffer.concat(chunks, length),
          terminated: true,
        };
        chunks.length = 0;
        length = 0;
        overflow = false;
        cursor = newline + 1;
      }
    }
    if (overflow || length > 0) {
      yield { line: overflow ? null : Buffer.concat(chunks, length), terminated: false };
    }
  }

  /**
   * Reads one day file strictly: every terminated line must be a valid
   * record, or the read fails. The unterminated final line of any day file is
   * an append that was never confirmed (a crash in the middle of an append): it
   * is skipped and counted, whichever day file it is in.
   */
  private async scanDayFile(
    path: string,
    day: string,
    sink: JournalSink,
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
      if (!stat.isFile() || stat.size > ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES) {
        throw new OrchestratorTickJournalUnreadableError();
      }
      const stream = handle.createReadStream({ autoClose: false });
      try {
        for await (const { line, terminated } of this.boundedLines(stream)) {
          if (!terminated) {
            if (line === null) {
              throw new OrchestratorTickJournalUnreadableError();
            }
            skippedMalformedLines += 1;
            continue;
          }
          const record = this.parseLine(line, day);
          sink.entry({
            record: record.record,
            // Stored bytes: the line as written (whitespace included) and its line feed.
            storedBytes: (line?.length ?? 0) + 1,
            ...(record.redacted ? { redacted: true } : {}),
          });
        }
      } finally {
        stream.destroy();
      }
    } catch (error: unknown) {
      if (
        error instanceof OrchestratorTickJournalUnreadableError ||
        error instanceof OrchestratorTickJournalLimitError
      ) {
        throw error;
      }
      throw new OrchestratorTickJournalUnreadableError();
    } finally {
      await handle.close();
    }
    return skippedMalformedLines;
  }

  /** A terminated line is a valid record or the journal is unreadable. */
  private parseLine(
    line: Buffer | null,
    day: string,
  ): { record: OrchestratorTickRecord; redacted: boolean } {
    if (line === null || line.length === 0) {
      throw new OrchestratorTickJournalUnreadableError();
    }
    let validated: ValidatedRecord;
    try {
      validated = validateRecord(JSON.parse(LINE_DECODER.decode(line)) as unknown, this.isProxy, true);
    } catch {
      throw new OrchestratorTickJournalUnreadableError();
    }
    if (!validated.ok) {
      throw new OrchestratorTickJournalUnreadableError();
    }
    // A record belongs to the file of its own UTC day: pruning is by file name, so a misplaced record could be lost.
    if (validated.day !== day) {
      throw new OrchestratorTickJournalUnreadableError();
    }
    const hit = { found: false };
    const copy = withheldCopy(validated.record, hit) as OrchestratorTickRecord;
    return { record: hit.found ? copy : validated.record, redacted: hit.found };
  }

  private pruneMemory(cutoff: string): number {
    let removed = 0;
    for (let index = this.memory.length - 1; index >= 0; index -= 1) {
      const entry = this.memory[index];
      const startedAt = parseTimestamp(entry.record.startedAt);
      if (startedAt !== null && utcDay(startedAt) < cutoff) {
        this.memory.splice(index, 1);
        this.memoryBytes -= entry.storedBytes;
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

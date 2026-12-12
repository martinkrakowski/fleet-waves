/**
 * `fleet-v2 conductor pass-health [--threshold-minutes <n>]`: a read-only
 * check that live runs the driver should advance have in fact advanced
 * recently. It answers one question for a watchdog: is every run that ought
 * to be moving stuck for longer than a bounded threshold?
 *
 * It reads only the lane-run repository list, the lane-run journals and the
 * pass-trace ring through read-only, bounded stores (a corrupt or missing file
 * is `store-unreadable`, never quarantined or created), writes
 * nothing, takes no lock and never contacts a lane host. Advancement is the
 * recorded time of a run's latest journal entry of any kind. Known limit: a CLI
 * stop or resume append is a journal entry too, so it counts as advancement.
 *
 * Output is exactly one JSON line on stdout carrying closed reason codes only:
 * never a path, an exception text or a string copied from a record. Exit `0`
 * healthy, `1` unhealthy, `2` usage error. No pass error code is recorded on
 * the current store, so `latestPassErrorCode` is always `null`.
 *
 * Every untrusted record is snapshotted once (`snapshotPlainDataRecord` and
 * `readBoundedDenseArray`, wrapped so a throwing trap is a typed result) before
 * any field is read; no getter ever runs. Every refusal is a typed unhealthy
 * result, never a throw. Cost is `O(runs + entries)` under a hard cap, checked
 * before elements are walked.
 */

import {
  DEFAULT_STALL_THRESHOLDS,
  LANE_RUN_STATES,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  readBoundedStoreBytes,
  isCanonicalIso,
  isLegitimateIdleWait,
  isTerminalLaneRunState,
  journalsForRuns,
  lastAdvancedAtIsoOf,
  laneRunJournalState,
  readBoundedDenseArray,
  snapshotPlainDataRecord,
  type LaneRunJournalEntryRecord,
  type LaneRunRecord,
} from '@fleet/work-execution';

import { join } from 'node:path';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

export const DEFAULT_PASS_HEALTH_THRESHOLD_MINUTES: number = DEFAULT_STALL_THRESHOLDS.unadvancedMinutes;
export const MIN_PASS_HEALTH_THRESHOLD_MINUTES = 1;
export const MAX_PASS_HEALTH_THRESHOLD_MINUTES = 1440;
/** The most runs one check scans. */
const MAX_RUNS = 10_000;
/** The most journal entries one run may carry. */
const MAX_ENTRIES_PER_RUN = 10_000;
/** The most journal entries one check scans in total. */
const MAX_TOTAL_ENTRIES = 100_000;
/** The longest run id an entry may carry. */
const MAX_RUN_ID_LENGTH = 256;
/** The most argv tokens the flag reader walks. */
const MAX_ARGV_TOKENS = 16;
const DEFAULT_READ_TIMEOUT_MS = 5_000;
const MS_PER_MINUTE = 60_000;
/** A journal or pass time this far ahead of the clock is not evidence of advancement. */
const CLOCK_SKEW_ALLOWANCE_MS = 5 * MS_PER_MINUTE;
/** The most bytes of the pass-trace ring the check reads. */
const MAX_PASS_TRACE_BYTES = 1024 * 1024;

export type PassHealthReason =
  | 'advancing'
  | 'idle'
  | 'no-run-advanced'
  | 'invalid-clock'
  | 'store-unreadable'
  | 'malformed-state'
  | 'invalid-timestamp'
  | 'state-too-large'
  | 'no-recent-pass';

export interface PassHealthResult {
  readonly status: 'healthy' | 'unhealthy';
  readonly reason: PassHealthReason;
  readonly thresholdMinutes: number;
  readonly liveRunCount: number | null;
  readonly advanceableRunCount: number | null;
  readonly oldestAgeMinutes: number | null;
  readonly latestPassErrorCode: null;
}

export interface PassHealthOptions {
  /** Longest one store read may take; tests only, production uses 5 s. */
  readonly readTimeoutMs?: number;
}

/** The two read-only ports the check consumes. */
export interface PassHealthPorts {
  /** The recorded time of the driver's latest pass, or null when none is on record; read only when every live run is waiting. */
  readonly lastPassAtIso?: () => Promise<unknown>;
  readonly laneRunRepository: { readonly list: () => Promise<unknown> };
  readonly laneRunJournal: {
    readonly listForRun: (runId: string) => Promise<unknown>;
    readonly listForRuns?: (runIds: readonly string[]) => Promise<unknown>;
  };
}

function unhealthy(
  reason: PassHealthReason,
  thresholdMinutes: number,
  counts?: { live: number; advanceable: number; oldest: number | null },
): PassHealthResult {
  return {
    status: 'unhealthy',
    reason,
    thresholdMinutes,
    liveRunCount: counts?.live ?? null,
    advanceableRunCount: counts?.advanceable ?? null,
    oldestAgeMinutes: counts?.oldest ?? null,
    latestPassErrorCode: null,
  };
}

function usageError(io: CliIo, message: string): null {
  io.stderr(`${message}\n${CONDUCTOR_HELP}\n`);
  return null;
}

/**
 * The `--threshold-minutes` value, or `null` after a usage error on stderr
 * (the caller exits 2). Strict decimal integer in 1..1440, given at most once;
 * an unknown flag, an empty value or a positional is refused.
 */
export function readPassHealthFlags(argv: readonly string[], io: CliIo): { readonly thresholdMinutes: number } | null {
  let tokens: string[];
  try {
    if (!Array.isArray(argv) || argv.length > MAX_ARGV_TOKENS) {
      return usageError(io, 'conductor pass-health: too many arguments');
    }
    tokens = [];
    for (let index = 0; index < argv.length; index += 1) {
      const token: unknown = argv[index];
      if (typeof token !== 'string') {
        return usageError(io, 'conductor pass-health: unreadable argument');
      }
      tokens.push(token);
    }
  } catch {
    return usageError(io, 'conductor pass-health: unreadable argument');
  }
  let raw: string | undefined;
  let seen = false;
  let pendingValue = false;
  for (const token of tokens) {
    if (pendingValue) {
      pendingValue = false;
      raw = token;
      continue;
    }
    if (token === '--threshold-minutes' || token.startsWith('--threshold-minutes=')) {
      if (seen) {
        return usageError(io, 'conductor pass-health: --threshold-minutes given more than once');
      }
      seen = true;
      if (token === '--threshold-minutes') {
        pendingValue = true;
      } else {
        raw = token.slice('--threshold-minutes='.length);
      }
      continue;
    }
    return usageError(
      io,
      token.startsWith('--')
        ? 'conductor pass-health: unknown or unsupported flag'
        : 'conductor pass-health takes no positional arguments',
    );
  }
  if (pendingValue) {
    return usageError(io, 'conductor pass-health: --threshold-minutes requires a value');
  }
  if (raw === undefined) {
    return { thresholdMinutes: DEFAULT_PASS_HEALTH_THRESHOLD_MINUTES };
  }
  const value = /^[1-9][0-9]*$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= MIN_PASS_HEALTH_THRESHOLD_MINUTES && value <= MAX_PASS_HEALTH_THRESHOLD_MINUTES)) {
    return usageError(
      io,
      `conductor pass-health: --threshold-minutes must be an integer from ${MIN_PASS_HEALTH_THRESHOLD_MINUTES} to ${MAX_PASS_HEALTH_THRESHOLD_MINUTES}`,
    );
  }
  return { thresholdMinutes: value };
}

/** Thrown inside the evaluation only; mapped to a typed result at its edge. */
class PassHealthRefusal extends Error {
  constructor(readonly reason: PassHealthReason) {
    super(reason);
  }
}

function snapshotRecord(value: unknown): Record<string, unknown> | null {
  try {
    return snapshotPlainDataRecord(value);
  } catch {
    return null;
  }
}

/**
 * The own `length` data property of an array, read through its descriptor so no
 * `get` trap or getter runs; 0 when the value is not an array or the descriptor
 * is not a plain number (`readBoundedDenseArray` then refuses it).
 */
function declaredLengthOf(value: unknown): number {
  try {
    if (!Array.isArray(value)) {
      return 0;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, 'length');
    return descriptor !== undefined && typeof descriptor.value === 'number' ? descriptor.value : 0;
  } catch {
    return 0;
  }
}

/** A dense array of at most `cap` elements; over-cap is `state-too-large`, anything else bad is `malformed-state`. */
function denseArrayOf(value: unknown, cap: number): readonly unknown[] {
  try {
    if (declaredLengthOf(value) > cap) {
      throw new PassHealthRefusal('state-too-large');
    }
    const read = readBoundedDenseArray(value, cap);
    if (read === null) {
      throw new PassHealthRefusal('malformed-state');
    }
    return read.array;
  } catch (error) {
    throw error instanceof PassHealthRefusal ? error : new PassHealthRefusal('malformed-state');
  }
}

/** One awaited store read bounded by a timer that is always cleared; a rejection or expiry is `store-unreadable`. */
async function boundedRead(call: () => Promise<unknown>, timeoutMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new PassHealthRefusal('store-unreadable')), timeoutMs);
    });
    return await Promise.race([call(), expiry]);
  } catch {
    throw new PassHealthRefusal('store-unreadable');
  } finally {
    clearTimeout(timer);
  }
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value === '') {
    throw new PassHealthRefusal('malformed-state');
  }
  return value;
}

function runRecordOf(value: unknown): LaneRunRecord {
  const record = snapshotRecord(value);
  if (record === null) {
    throw new PassHealthRefusal('malformed-state');
  }
  requireString(record, 'runId');
  const parked = record.parked;
  if (parked !== null && snapshotRecord(parked) === null) {
    throw new PassHealthRefusal('malformed-state');
  }
  if (record.tier !== 1 && record.tier !== 2) {
    throw new PassHealthRefusal('malformed-state');
  }
  return record as unknown as LaneRunRecord;
}

function journalEntryOf(value: unknown): LaneRunJournalEntryRecord {
  const entry = snapshotRecord(value);
  if (entry === null) {
    throw new PassHealthRefusal('malformed-state');
  }
  requireString(entry, 'kind');
  // Every entry of a per-run journal names its run: a null, empty or oversized id is malformed.
  if (typeof entry.runId !== 'string' || entry.runId === '' || entry.runId.length > MAX_RUN_ID_LENGTH) {
    throw new PassHealthRefusal('malformed-state');
  }
  // A non-canonical recorded time is malformed; an invalid-timestamp is only an empty journal.
  if (!isCanonicalIso(entry.recordedAtIso)) {
    throw new PassHealthRefusal('malformed-state');
  }
  if (entry.kind === 'conduct' && !(typeof entry.state === 'string' && (LANE_RUN_STATES as readonly string[]).includes(entry.state))) {
    throw new PassHealthRefusal('malformed-state');
  }
  return entry as unknown as LaneRunJournalEntryRecord;
}

interface RunView {
  readonly record: LaneRunRecord;
  readonly entries: readonly LaneRunJournalEntryRecord[];
}

async function readRunViews(ports: PassHealthPorts | null | undefined, timeoutMs: number): Promise<RunView[]> {
  let repository: PassHealthPorts['laneRunRepository'];
  let journal: PassHealthPorts['laneRunJournal'];
  try {
    if (ports === null || ports === undefined) {
      throw new PassHealthRefusal('malformed-state');
    }
    repository = ports.laneRunRepository;
    journal = ports.laneRunJournal;
    if (typeof repository?.list !== 'function' || journal === null || typeof journal !== 'object') {
      throw new PassHealthRefusal('store-unreadable');
    }
  } catch (error) {
    throw error instanceof PassHealthRefusal ? error : new PassHealthRefusal('store-unreadable');
  }
  const listed = await boundedRead(() => repository.list(), timeoutMs);
  if (!Array.isArray(listed)) {
    throw new PassHealthRefusal('store-unreadable');
  }
  const records = denseArrayOf(listed, MAX_RUNS).map(runRecordOf);
  const runIds = records.map((record) => record.runId);
  // An optional `listForRuns` that is not a function is absent: fall back to `listForRun`.
  const batch: unknown = journal.listForRuns;
  const facade: Parameters<typeof journalsForRuns>[0] = {
    listForRun: (runId) => journal.listForRun(runId) as ReturnType<typeof journal.listForRun> & never,
    ...(typeof batch === 'function'
      ? { listForRuns: (ids: readonly string[]) => (batch as (ids: readonly string[]) => never).call(journal, ids) }
      : {}),
  };
  const journals = await boundedRead(() => journalsForRuns(facade, runIds), timeoutMs);
  if (!(journals instanceof Map)) {
    throw new PassHealthRefusal('store-unreadable');
  }
  let total = 0;
  return records.map((record) => {
    const list = journals.get(record.runId) ?? [];
    const entries = denseArrayOf(list, MAX_ENTRIES_PER_RUN).map(journalEntryOf);
    total += entries.length;
    if (total > MAX_TOTAL_ENTRIES) {
      throw new PassHealthRefusal('state-too-large');
    }
    return { record, entries };
  });
}

/** Whether the latest recorded driver pass is within the threshold (and not far in the future). */
async function passIsRecent(
  ports: PassHealthPorts | null | undefined,
  nowMs: number,
  thresholdMinutes: number,
  timeoutMs: number,
): Promise<boolean> {
  try {
    const read = ports?.lastPassAtIso;
    if (typeof read !== 'function') {
      return false;
    }
    const at = await boundedRead(() => read.call(ports), timeoutMs);
    if (!isCanonicalIso(at)) {
      return false;
    }
    const elapsedMs = nowMs - Date.parse(at);
    return elapsedMs >= -CLOCK_SKEW_ALLOWANCE_MS && elapsedMs <= thresholdMinutes * MS_PER_MINUTE;
  } catch {
    return false;
  }
}

/** The verdict over the runs. Never throws; every refusal is a typed unhealthy result. */
export async function evaluatePassHealth(
  ports: PassHealthPorts | null | undefined,
  nowIso: unknown,
  thresholdMinutes: number,
  options: PassHealthOptions = {},
): Promise<PassHealthResult> {
  if (!isCanonicalIso(nowIso)) {
    return unhealthy('invalid-clock', thresholdMinutes);
  }
  const nowMs = Date.parse(nowIso);
  try {
    const views = await readRunViews(ports, options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS);
    let liveRunCount = 0;
    let advanceableRunCount = 0;
    let oldestAgeMinutes: number | null = null;
    let anyFresh = false;
    let idleWaitCount = 0;
    for (const { record, entries } of views) {
      const state = laneRunJournalState(entries, record.runId);
      if (isTerminalLaneRunState(state)) {
        continue;
      }
      liveRunCount += 1;
      if (record.parked !== null || state === 'parked') {
        continue;
      }
      if (isLegitimateIdleWait(record, entries)) {
        idleWaitCount += 1;
        continue;
      }
      advanceableRunCount += 1;
      const lastAdvancedAtIso = lastAdvancedAtIsoOf(entries, record.runId);
      if (lastAdvancedAtIso === null) {
        throw new PassHealthRefusal('invalid-timestamp');
      }
      const elapsedMs = nowMs - Date.parse(lastAdvancedAtIso);
      // A time well ahead of the clock is not evidence of advancement.
      if (elapsedMs < -CLOCK_SKEW_ALLOWANCE_MS) {
        throw new PassHealthRefusal('invalid-timestamp');
      }
      // An age exactly equal to the threshold is still healthy.
      if (elapsedMs <= thresholdMinutes * MS_PER_MINUTE) {
        anyFresh = true;
      }
      const ageMinutes = Math.max(0, Math.floor(elapsedMs / MS_PER_MINUTE));
      if (oldestAgeMinutes === null || ageMinutes > oldestAgeMinutes) {
        oldestAgeMinutes = ageMinutes;
      }
    }
    const counts = { live: liveRunCount, advanceable: advanceableRunCount, oldest: oldestAgeMinutes };
    if (advanceableRunCount === 0) {
      // Runs that all wait on the forge or the merge train are quiet by design,
      // but only while the driver is still passing: a stale pass is not idle.
      if (idleWaitCount > 0 && !(await passIsRecent(ports, nowMs, thresholdMinutes, options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS))) {
        return unhealthy('no-recent-pass', thresholdMinutes, counts);
      }
      return { ...unhealthy('idle', thresholdMinutes, counts), status: 'healthy' };
    }
    if (anyFresh) {
      return { ...unhealthy('advancing', thresholdMinutes, counts), status: 'healthy' };
    }
    return unhealthy('no-run-advanced', thresholdMinutes, counts);
  } catch (error) {
    return unhealthy(error instanceof PassHealthRefusal ? error.reason : 'malformed-state', thresholdMinutes);
  }
}

/** `conductor pass-health`: flags, one evaluation, one JSON line, the exit code. */
export async function passHealthCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const flags = readPassHealthFlags(argv, io);
  if (flags === null) {
    return 2;
  }
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const result = await evaluatePassHealth(
    options.stateDir === undefined
      ? (runtime.conductor as unknown as PassHealthPorts)
      : readOnlyStatePorts(options.stateDir),
    nowIso,
    flags.thresholdMinutes,
  );
  io.stdout(`${JSON.stringify(result)}\n`);
  return result.status === 'healthy' ? 0 : 1;
}

/** One read-only store read: a missing file is an unreadable store here, never an empty one. */
async function requirePresent(stateDir: string, fileName: string): Promise<void> {
  const probe = await readBoundedStoreBytes(join(stateDir, fileName), 1);
  if (probe.status === 'missing') {
    throw new PassHealthRefusal('store-unreadable');
  }
}

/** The newest canonical `nowIso` of the pass-trace ring, read once and bounded; null when absent or unreadable. */
async function lastPassAtIsoOf(stateDir: string): Promise<string | null> {
  const read = await readBoundedStoreBytes(join(stateDir, 'conductor-passes.json'), MAX_PASS_TRACE_BYTES);
  if (read.status !== 'ok') {
    return null;
  }
  const parsed: unknown = JSON.parse(read.bytes.toString('utf8'));
  const items = denseArrayOf(parsed, 1000);
  let newest: string | null = null;
  for (const item of items) {
    const record = snapshotRecord(item);
    const at = record?.nowIso;
    if (isCanonicalIso(at) && (newest === null || at > newest)) {
      newest = at;
    }
  }
  return newest;
}

/**
 * Read-only ports over a durable state directory. The stores are built with
 * `readOnly`, so an unreadable file is a read error and is never quarantined,
 * copied, chmodded or pruned, and every read is bounded. The check never writes.
 */
function readOnlyStatePorts(stateDir: string): PassHealthPorts {
  const repository = new LaneRunRepositoryAdapter({ stateDir, readOnly: true });
  const journal = new LaneRunJournalAdapter({ stateDir, readOnly: true });
  return {
    laneRunRepository: {
      list: async () => {
        await requirePresent(stateDir, 'lane-runs.json');
        return await repository.list();
      },
    },
    laneRunJournal: {
      listForRun: async (runId) => {
        await requirePresent(stateDir, 'run-journal.json');
        return await journal.listForRun(runId);
      },
      listForRuns: async (runIds) => {
        await requirePresent(stateDir, 'run-journal.json');
        return await journal.listForRuns(runIds);
      },
    },
    lastPassAtIso: () => lastPassAtIsoOf(stateDir),
  };
}

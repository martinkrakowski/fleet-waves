/**
 * The sentinel's reading of repeated gate failures: one row for each failing file of a failed gate check, taken
 * from the stored runs, attempts and action journal. Read-only. Records are read through own data properties
 * only; anything unreadable or malformed makes the whole reading unavailable, never a shorter list.
 *
 * Cost bound: at most 64 runs, 8 attempts a run (so at most 512 per-attempt journal reads) and 256 rows. A
 * reading that left anything out for one of these says so with `cut`.
 */
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import {
  isZonedIsoDateTime,
  nonPassingGatePredicatesOf,
  parseStoredPredicateResult,
  type ActionJournalEntryRecord,
  type AttemptRepositoryAdapter,
  type ExecutionJournalAdapter,
} from '@fleet/work-execution';

const WINDOW_MS = 60 * 60_000;
const MAX_RUNS = 64;
const MAX_ATTEMPTS_PER_RUN = 8;
const MAX_ROWS = 256;
/** The longest run id the invariant snapshot carries. */
const MAX_RUN_ID_CHARS = 256;
const MAX_RUN_ENTRIES = 100_000;
/** The stores bound their own files; no second limit is put on the number of records. */
const STORE_LIST_MAX = Number.MAX_SAFE_INTEGER;
/** The one `refused` result entry of the gate that is stored as plain text: its results did not match the spec. */
const PLAIN_REFUSAL = 'Gate predicate results do not match the frozen acceptance spec';

export function ownData(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || types.isProxy(record)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

export function denseList(value: unknown, max: number): readonly unknown[] | null {
  if (!Array.isArray(value) || types.isProxy(value) || value.length > max) return null;
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (descriptor === undefined || !('value' in descriptor)) return null;
    out.push(descriptor.value);
  }
  return out;
}

export interface GateFailureRun {
  readonly runId: string;
  /** Oldest first; `null` when the run record's list could not be read. */
  readonly attemptIds: readonly string[] | null;
  /** The run's journal entries. */
  readonly entries: unknown;
}

export interface GateRepeatFailureRow {
  readonly signature: string;
  readonly runId: string;
  readonly failedAtIso: string;
}

/** The rows alone, or marked `cut` when a limit on runs, attempts or rows left something out. */
export type GateRepeatFailures = readonly GateRepeatFailureRow[] | { readonly rows: readonly GateRepeatFailureRow[]; readonly cut: true };

export interface GateRepeatFailuresDeps {
  readonly runs: readonly GateFailureRun[];
  readonly attemptStore: Pick<AttemptRepositoryAdapter, 'listAllAttempts'>;
  readonly actionJournal: Pick<ExecutionJournalAdapter, 'listAllJournalEntries' | 'listJournalEntriesForAttempt'>;
  readonly nowMs: number;
  /** When the reading must be done, on the same scale as `clock`. */
  readonly deadlineAtMs: number;
  /** Elapsed time, `performance.now` unless given. */
  readonly clock?: () => number;
}

/** Whether a time is no older than the window. A time after the clock is kept: the check judges it, not the reading. */
function inWindow(atMs: number, nowMs: number): boolean {
  return atMs >= nowMs - WINDOW_MS;
}

function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** The time of the run's newest journal entry inside the window; `undefined` when it has none, `null` when malformed. */
function newestEntryMs(entries: unknown, nowMs: number): number | undefined | null {
  const list = denseList(entries, MAX_RUN_ENTRIES);
  if (list === null) return null;
  let newest: number | undefined;
  for (const entry of list) {
    const at = ownData(entry, 'recordedAtIso');
    if (!isZonedIsoDateTime(at)) return null;
    const atMs = Date.parse(at);
    if (inWindow(atMs, nowMs) && (newest === undefined || atMs > newest)) newest = atMs;
  }
  return newest;
}

/** The runs with a journal entry in the window, newest entry first, and whether more than 64 had one. */
function recentRuns(runs: readonly GateFailureRun[], nowMs: number): { readonly runs: readonly GateFailureRun[]; readonly cut: boolean } | null {
  const recent: { run: GateFailureRun; atMs: number }[] = [];
  for (const run of runs) {
    const atMs = newestEntryMs(run.entries, nowMs);
    if (atMs === null) return null;
    if (atMs !== undefined) recent.push({ run, atMs });
  }
  recent.sort((a, b) => b.atMs - a.atMs || byCodeUnit(a.run.runId, b.run.runId));
  return { runs: recent.slice(0, MAX_RUNS).map((item) => item.run), cut: recent.length > MAX_RUNS };
}

async function attemptsById(attemptStore: GateRepeatFailuresDeps['attemptStore']): Promise<ReadonlyMap<string, unknown> | null> {
  const listed = denseList(await attemptStore.listAllAttempts(), STORE_LIST_MAX);
  if (listed === null) return null;
  const byId = new Map<string, unknown>();
  for (const attempt of listed) {
    const id = ownData(attempt, 'id');
    if (typeof id !== 'string') return null;
    byId.set(id, attempt);
  }
  return byId;
}

/** `undefined` for an attempt with no collected head, `null` for a malformed record. */
function collectedHead(attempt: unknown): string | undefined | null {
  const artifacts = ownData(attempt, 'artifacts');
  if (artifacts === null) return undefined;
  const head = ownData(artifacts, 'headCommit');
  return typeof head === 'string' && head !== '' ? head : null;
}

type EntriesFor = (attemptId: string) => Promise<readonly unknown[] | null>;

function groupByAttempt(entries: readonly unknown[]): ReadonlyMap<string, readonly unknown[]> | null {
  const grouped = new Map<string, unknown[]>();
  for (const entry of entries) {
    const attemptId = ownData(entry, 'attemptId');
    if (typeof attemptId !== 'string') return null;
    const group = grouped.get(attemptId);
    if (group === undefined) grouped.set(attemptId, [entry]);
    else group.push(entry);
  }
  return grouped;
}

/** The action journal read once and grouped by attempt, or read per attempt when the store can only do that. */
async function journalReader(journal: GateRepeatFailuresDeps['actionJournal']): Promise<EntriesFor | null> {
  const answer: unknown = await journal.listAllJournalEntries();
  const outcome = ownData(answer, 'outcome');
  if (outcome === 'per-attempt-only') {
    return async (attemptId) => denseList(await journal.listJournalEntriesForAttempt(attemptId), STORE_LIST_MAX);
  }
  if (outcome !== 'listed') return null;
  const entries = denseList(ownData(answer, 'entries'), STORE_LIST_MAX);
  if (entries === null) return null;
  const grouped = groupByAttempt(entries);
  return grouped === null ? null : async (attemptId) => grouped.get(attemptId) ?? [];
}

interface FailureTime {
  readonly ms: number;
  readonly iso: string;
}

/** Whether every entry can be read, and every `accept` entry has a zoned time, whatever its head or run. */
function entriesAreReadable(entries: readonly unknown[]): boolean {
  return entries.every((entry) => {
    const action = ownData(entry, 'action');
    if (typeof action !== 'string' || typeof ownData(entry, 'id') !== 'string' || typeof ownData(entry, 'attemptId') !== 'string') {
      return false;
    }
    return action !== 'accept' || isZonedIsoDateTime(ownData(entry, 'recordedAtIso'));
  });
}

/** The newest time of checked result entries; `undefined` without one. */
function newestResultTime(results: readonly unknown[]): FailureTime | undefined {
  let newest: FailureTime | undefined;
  for (const entry of results) {
    const iso = String(ownData(entry, 'recordedAtIso'));
    const ms = Date.parse(iso);
    if (newest === undefined || ms > newest.ms) newest = { ms, iso };
  }
  return newest;
}

function safePart(text: string, max: number): string {
  return text.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, max);
}

/** `<name>:<hash of the whole path>:<base name>`, at most 60 characters. */
function signatureOf(name: string, file: string): string {
  const hash = createHash('sha256').update(file).digest('hex').slice(0, 8);
  return `${safePart(name, 20)}:${hash}:${safePart(file.slice(file.lastIndexOf('/') + 1), 30)}`;
}

/** The result entries of the latest gate run stored for a head, the ones the failing predicates are taken from. */
function latestRunResults(entries: readonly unknown[], attemptId: string, head: string): readonly unknown[] {
  const prefix = `${attemptId}:accept:${head}`;
  let latest = -1;
  let results: unknown[] = [];
  for (const entry of entries) {
    const id = String(ownData(entry, 'id'));
    const match = id.startsWith(prefix) ? /^(?:\/g(\d+))?:(\d+)$/.exec(id.slice(prefix.length)) : null;
    if (match === null || ownData(entry, 'action') !== 'accept') continue;
    const run = Number(match[1] ?? 0);
    if (run > latest) {
      latest = run;
      results = [];
    }
    // Index 0 is the run's intent, not a result.
    if (run === latest && Number(match[2]) > 0) results.push(entry);
  }
  return results;
}

/** Whether a failed result cannot be read, or names only some of its failing files. */
function losesFailingFiles(entry: unknown): boolean {
  const parsed = parseStoredPredicateResult(entry as ActionJournalEntryRecord);
  if (parsed !== null) return parsed.verdict === 'fail' && parsed.failingFilesTruncated === true;
  return ownData(entry, 'status') === 'refused' && ownData(entry, 'detail') !== PLAIN_REFUSAL;
}

/** `null` when the rows of this head could not all be named. `results` are those of the latest gate run. */
function failingSignatures(
  entries: readonly unknown[],
  results: readonly unknown[],
  attemptId: string,
  head: string,
): readonly string[] | null {
  if (results.some(losesFailingFiles)) return null;
  const predicates = nonPassingGatePredicatesOf(entries as readonly ActionJournalEntryRecord[], attemptId, head);
  return predicates
    .filter((predicate) => predicate.verdict === 'fail')
    .flatMap((predicate) => (predicate.failingFiles ?? []).map((file) => signatureOf(predicate.name, file)));
}

/** One run's rows, the newest time of each signature; `null` when an attempt or its entries cannot be read. */
async function runFailures(
  attemptIds: readonly string[],
  attempts: ReadonlyMap<string, unknown>,
  entriesFor: EntriesFor,
  nowMs: number,
): Promise<ReadonlyMap<string, FailureTime> | null> {
  const found = new Map<string, FailureTime>();
  for (const attemptId of attemptIds.slice(-MAX_ATTEMPTS_PER_RUN)) {
    const attempt = attempts.get(attemptId);
    if (attempt === undefined) return null;
    const head = collectedHead(attempt);
    if (head === null) return null;
    if (head === undefined) continue;
    const entries = await entriesFor(attemptId);
    // A collected head always has journal entries; none means the journal is not the whole record.
    if (entries === null || entries.length === 0) return null;
    if (!entriesAreReadable(entries)) return null;
    const results = latestRunResults(entries, attemptId, head);
    const failedAt = newestResultTime(results);
    if (failedAt === undefined || !inWindow(failedAt.ms, nowMs)) continue;
    const signatures = failingSignatures(entries, results, attemptId, head);
    if (signatures === null) return null;
    for (const signature of signatures) {
      const earlier = found.get(signature);
      if (earlier === undefined || failedAt.ms > earlier.ms) found.set(signature, failedAt);
    }
  }
  return found;
}

/**
 * The failing files of failed gate checks in the last 60 minutes, newest first, at most 256 rows. `null` when a
 * store or a record cannot be read or the deadline has passed, never an empty or shorter list.
 */
export async function readGateRepeatFailures(deps: GateRepeatFailuresDeps): Promise<GateRepeatFailures | null> {
  try {
    return await gateRepeatFailures(deps);
  } catch {
    return null;
  }
}

async function gateRepeatFailures(deps: GateRepeatFailuresDeps): Promise<GateRepeatFailures | null> {
  const { nowMs } = deps;
  if (!Number.isFinite(nowMs)) return null;
  const recent = recentRuns(deps.runs, nowMs);
  if (recent === null) return null;
  const clock = deps.clock ?? (() => performance.now());
  const expired = (): boolean => clock() >= deps.deadlineAtMs;
  if (expired()) return null;
  const attempts = await attemptsById(deps.attemptStore);
  if (attempts === null || expired()) return null;
  const journal = await journalReader(deps.actionJournal);
  if (journal === null || expired()) return null;
  const entriesFor: EntriesFor = async (attemptId) => {
    const entries = await journal(attemptId);
    return expired() ? null : entries;
  };
  const rows: (GateRepeatFailureRow & { readonly ms: number })[] = [];
  let cut = recent.cut;
  for (const { runId, attemptIds } of recent.runs) {
    if (attemptIds === null || runId.length > MAX_RUN_ID_CHARS) return null;
    const found = await runFailures(attemptIds, attempts, entriesFor, nowMs);
    if (found === null) return null;
    cut ||= attemptIds.length > MAX_ATTEMPTS_PER_RUN;
    for (const [signature, at] of found) rows.push({ signature, runId, failedAtIso: at.iso, ms: at.ms });
  }
  rows.sort((a, b) => b.ms - a.ms || byCodeUnit(a.signature, b.signature) || byCodeUnit(a.runId, b.runId));
  const kept = rows.slice(0, MAX_ROWS).map(({ signature, runId, failedAtIso }) => ({ signature, runId, failedAtIso }));
  return cut || rows.length > MAX_ROWS ? { rows: kept, cut: true } : kept;
}

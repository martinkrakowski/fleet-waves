/**
 * Read-only run facts for the sentinel invariants: which runs sit in the gating stage and since when, how many
 * runs are actively driven, and whether a run store could be read at all. It reads through the read-only
 * run and journal stores only, never takes a lease and never writes. A store that is unreadable, a record
 * that is malformed, or a read that outlasts the deadline is `{ unavailable: true }`, never an empty fact.
 *
 * Hostile-input rule: every record is read through own data properties only (a getter is never run), a
 * list must be a dense array, and at most `INVARIANT_RUN_FACTS_MAX_RUNS` ACTIVE (non-terminal, not parked) runs are assessed. The cap
 * applies to the live set (a run's state is a journal projection, so terminal runs are filtered by it), never
 * to the history of finished runs; the whole store is bounded separately by `INVARIANT_RUN_STORE_MAX_RUNS`,
 * and the store file read itself by the adapter's byte cap. A live set over the cap is unavailable, never ok.
 *
 * Cost bound: one run list, one batched journal read (or one read per run), linear in the stored runs.
 */

import { types } from 'node:util';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { gateJobKey, isSecondRunMarkerEntryId, runnerHasHostName } from '../../domain/execution-records.js';
import { LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunRepositoryPort } from '../../application/ports/out/LaneRunRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../../application/ports/out/LaneRunJournalPort.out-port.js';
import type { AttemptRepositoryPort } from '../../application/ports/out/AttemptRepositoryPort.out-port.js';
import type {
  WorktreeExistencePort,
  WorktreeExistenceRequest,
} from '../../application/ports/out/WorktreeExistencePort.out-port.js';
import { isPhantomGuardState } from '../../domain/phantom-run-guard.js';
import { laneRunJournalPendingIntent, type LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';

/** The most live (non-terminal) runs the invariants will assess. */
export const INVARIANT_RUN_FACTS_MAX_RUNS = 512;
/** The most runs, finished ones included, the probe will read journals for; beyond it the store is unassessable. */
export const INVARIANT_RUN_STORE_MAX_RUNS = 20_000;

export interface InvariantRunFacts {
  /** Runs in the gating stage, with the time of their latest conduct entry. */
  readonly gatingRuns: readonly {
    readonly runId: string;
    readonly gatingSinceIso: string;
    readonly gateHost: string;
    /** The run's latest attempt, whose gate the run is waiting on; absent when the run records none. */
    readonly attemptId?: string;
  }[];
  /** Live runs that are being driven: not terminal and not parked. */
  readonly activeRuns: number;
}

export type InvariantRunFactsReading = InvariantRunFacts | { readonly unavailable: true };

export interface InvariantRunFactsDeps {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun' | 'listForRuns'>;
  /** The gate host name every gating run is reported on. Absent: a gating run is unavailable, never guessed. */
  readonly gateHost?: string;
}

const UNAVAILABLE = Object.freeze({ unavailable: true as const });
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function ownValue(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || types.isProxy(record)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

function denseArray(value: unknown, max: number): readonly unknown[] | null {
  if (!Array.isArray(value) || types.isProxy(value) || value.length > max) return null;
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (descriptor === undefined || !('value' in descriptor)) return null;
    out.push(descriptor.value);
  }
  return out;
}

/** The state of the latest conduct entry and its time, from one run's journal entries. */
function latestConduct(entries: readonly unknown[]): { state: string; recordedAtIso: string } | null | 'malformed' {
  let latest: { state: string; recordedAtIso: string } | null = null;
  for (const entry of entries) {
    // Every entry is checked, not only conduct entries: a malformed record anywhere makes the read unavailable.
    const kind = ownValue(entry, 'kind');
    const at = ownValue(entry, 'recordedAtIso');
    if (typeof kind !== 'string' || kind === '' || !isZonedIsoDateTime(at)) return 'malformed';
    if (kind !== 'conduct') continue;
    const state = ownValue(entry, 'state');
    if (typeof state !== 'string') return 'malformed';
    latest = { state, recordedAtIso: at };
  }
  return latest;
}

/** Reads the run facts. Never throws; a read that outlasts `deadlineMs` is unavailable. */
export async function readInvariantRunFacts(
  deps: InvariantRunFactsDeps,
  deadlineMs: number,
): Promise<InvariantRunFactsReading> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!(deadlineMs > 0)) return UNAVAILABLE;
    const timeout = new Promise<typeof UNAVAILABLE>((resolve) => {
      timer = setTimeout(() => resolve(UNAVAILABLE), deadlineMs);
    });
    const work = collect(deps).catch(() => UNAVAILABLE);
    return await Promise.race([work, timeout]);
  } catch {
    return UNAVAILABLE;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function collect(deps: InvariantRunFactsDeps): Promise<InvariantRunFactsReading> {
  const listed = denseArray(await deps.runRepo.list(), 100_000);
  if (listed === null) return UNAVAILABLE;
  const terminal: readonly string[] = LANE_RUN_TERMINAL_STATES;
  const runs: { runId: string; parked: boolean; attemptId?: string }[] = [];
  for (const record of listed) {
    const runId = ownValue(record, 'runId');
    if (typeof runId !== 'string' || !RUN_ID.test(runId)) return UNAVAILABLE;
    const parked = ownValue(record, 'parked');
    const attemptIds = ownValue(record, 'attemptIds');
    const lastAttempt = Array.isArray(attemptIds) ? Object.getOwnPropertyDescriptor(attemptIds, attemptIds.length - 1)?.value : undefined;
    runs.push({
      runId,
      parked: parked !== null && parked !== undefined,
      ...(typeof lastAttempt === 'string' && ATTEMPT_ID.test(lastAttempt) ? { attemptId: lastAttempt } : {}),
    });
  }
  // Only the journal knows a run's state, so every stored run is read to find the live ones; the store bound
  // keeps that linear and refuses a store too large to assess. The live cap is applied after the filter.
  if (runs.length > INVARIANT_RUN_STORE_MAX_RUNS) return UNAVAILABLE;
  const runIds = runs.map((run) => run.runId);
  const journals = await readJournals(deps, runIds);
  if (journals === null) return UNAVAILABLE;
  const gateHost = deps.gateHost;
  const gatingRuns: { runId: string; gatingSinceIso: string; gateHost: string; attemptId?: string }[] = [];
  let activeRuns = 0;
  for (const run of runs) {
    const entries = denseArray(journals.get(run.runId), 100_000);
    if (entries === null) return UNAVAILABLE;
    const conduct = latestConduct(entries);
    if (conduct === 'malformed') return UNAVAILABLE;
    const state = conduct?.state ?? 'ready';
    if (terminal.includes(state) || run.parked || state === 'parked') continue;
    if (activeRuns >= INVARIANT_RUN_FACTS_MAX_RUNS) return UNAVAILABLE;
    activeRuns += 1;
    if (state === 'gating') {
      if (conduct === null || gateHost === undefined || !HOST_NAME.test(gateHost)) return UNAVAILABLE;
      gatingRuns.push({
        runId: run.runId,
        gatingSinceIso: conduct.recordedAtIso,
        gateHost,
        ...(run.attemptId === undefined ? {} : { attemptId: run.attemptId }),
      });
    }
  }
  return { gatingRuns, activeRuns };
}

/**
 * Every attempt id of every run that is not terminal (a parked run included: it can resume, and its gate jobs
 * must outlive the pause). Read-only and bounded like `readInvariantRunFacts`; a malformed record, an
 * unreadable journal or a read past the deadline is `{ unavailable: true }`, never a shorter list.
 */
export async function readLiveRunAttemptIds(
  deps: Pick<InvariantRunFactsDeps, 'runRepo' | 'runJournal'>,
  deadlineMs: number,
): Promise<{ readonly attemptIds: readonly string[] } | { readonly unavailable: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!(deadlineMs > 0)) return UNAVAILABLE;
    const timeout = new Promise<typeof UNAVAILABLE>((resolve) => {
      timer = setTimeout(() => resolve(UNAVAILABLE), deadlineMs);
    });
    const work = collectLiveAttempts(deps).catch(() => UNAVAILABLE);
    return await Promise.race([work, timeout]);
  } catch {
    return UNAVAILABLE;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function collectLiveAttempts(
  deps: Pick<InvariantRunFactsDeps, 'runRepo' | 'runJournal'>,
): Promise<{ readonly attemptIds: readonly string[] } | { readonly unavailable: true }> {
  const listed = denseArray(await deps.runRepo.list(), INVARIANT_RUN_STORE_MAX_RUNS);
  if (listed === null) return UNAVAILABLE;
  const runs: { runId: string; attemptIds: readonly string[] }[] = [];
  for (const record of listed) {
    const runId = ownValue(record, 'runId');
    if (typeof runId !== 'string' || !RUN_ID.test(runId)) return UNAVAILABLE;
    const attemptIds = denseArray(ownValue(record, 'attemptIds'), 256);
    if (attemptIds === null || !attemptIds.every((id) => typeof id === 'string' && ATTEMPT_ID.test(id))) return UNAVAILABLE;
    runs.push({ runId, attemptIds: attemptIds as readonly string[] });
  }
  const journals = await readJournals(deps as InvariantRunFactsDeps, runs.map((run) => run.runId));
  if (journals === null) return UNAVAILABLE;
  const terminal: readonly string[] = LANE_RUN_TERMINAL_STATES;
  const ids = new Set<string>();
  for (const run of runs) {
    const entries = denseArray(journals.get(run.runId), 100_000);
    if (entries === null) return UNAVAILABLE;
    const conduct = latestConduct(entries);
    if (conduct === 'malformed') return UNAVAILABLE;
    if (terminal.includes(conduct?.state ?? 'ready')) continue;
    for (const id of run.attemptIds) ids.add(id);
  }
  return { attemptIds: [...ids] };
}

async function readJournals(
  deps: InvariantRunFactsDeps,
  runIds: readonly string[],
): Promise<ReadonlyMap<string, readonly unknown[]> | null> {
  const { listForRuns } = deps.runJournal;
  if (typeof listForRuns === 'function') {
    const read: unknown = await listForRuns.call(deps.runJournal, runIds);
    if (!(read instanceof Map)) return null;
    // A batch that omits a requested run is unreadable, never an empty journal.
    return runIds.every((runId) => read.has(runId)) ? (read as ReadonlyMap<string, readonly unknown[]>) : null;
  }
  if (typeof deps.runJournal.listForRun !== 'function') return null;
  const map = new Map<string, readonly unknown[]>();
  for (const runId of runIds) {
    const entries: unknown = await deps.runJournal.listForRun(runId);
    const dense = denseArray(entries, 100_000);
    if (dense === null) return null;
    map.set(runId, dense);
  }
  return map;
}

const ACCEPT_ENTRY_ID = /^(.+?):accept:([0-9a-f]{40}|[0-9a-f]{64})(?:\/g(\d{1,2}))?:/;

/**
 * The gate job key of an attempt's latest gate evaluation, from its action-journal entries: the accept entry
 * with the newest `recordedAtIso` names the head and the gate run (`<attemptId>:accept:<head>[/g<N>]:<step>`).
 * The second-run markers name no gate job and are passed over.
 * `null`: the attempt has stored no accept entry, so it has started no gate job. `'malformed'`: an entry that
 * claims to be an accept entry has no readable time, so the key cannot be trusted. Own data properties only.
 */
export function latestGateJobKey(entries: readonly unknown[], attemptId: string): string | null | 'malformed' {
  let best: { at: number; head: string; run: number } | null = null;
  for (const entry of entries) {
    const id = ownValue(entry, 'id');
    if (typeof id !== 'string' || !id.startsWith(attemptId + ':accept:')) continue;
    if (isSecondRunMarkerEntryId(id, attemptId)) continue;
    const match = ACCEPT_ENTRY_ID.exec(id);
    const at = ownValue(entry, 'recordedAtIso');
    if (match === null || match[1] !== attemptId || !isZonedIsoDateTime(at)) return 'malformed';
    const time = Date.parse(at);
    const run = match[3] === undefined ? 0 : Number(match[3]);
    if (best === null || time > best.at || (time === best.at && run >= best.run)) {
      best = { at: time, head: match[2] as string, run };
    }
  }
  return best === null ? null : gateJobKey(attemptId, best.head, best.run);
}

/** One active run's worktree placement, for INV10: ids, codes and an ISO time only. */
export interface InvariantActiveRunWorktree {
  readonly runId: string;
  readonly state: string;
  readonly enteredAtIso: string;
  readonly hasPlacement: boolean;
  readonly existence?: 'present' | 'absent' | 'unknown';
}

export interface InvariantActiveRunWorktreeDeps {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun' | 'listForRuns'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'findAttemptById'>;
  readonly worktreeExistence: WorktreeExistencePort;
  /** The clock for the pending-intent age bound; defaults to `Date.now`. */
  readonly nowMs?: () => number;
}

/** Steps whose open intent means a worktree is being created or moved. Any other open intent never hides a missing one. */
const WORKTREE_CHANGING_STEPS: ReadonlySet<string> = new Set(['prepare', 'dispatch']);
/** How long such an intent may stay open and still hide a missing worktree. */
const WORKTREE_CHANGING_INTENT_MAX_AGE_MS = 30 * 60 * 1000;

/** True when `pending` is a prepare or dispatch intent opened within the bound: its worktree may still be coming up. */
function pendingIntentHidesWorktree(
  entries: readonly LaneRunJournalEntryRecord[],
  pending: { readonly key: string; readonly step: string },
  nowMs: number,
): boolean {
  if (!WORKTREE_CHANGING_STEPS.has(pending.step)) return false;
  const opened = entries.find((entry) => entry.kind === 'intent' && entry.key === pending.key);
  const openedAtMs = opened === undefined ? Number.NaN : Date.parse(opened.recordedAtIso);
  const ageMs = nowMs - openedAtMs;
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= WORKTREE_CHANGING_INTENT_MAX_AGE_MS;
}

/**
 * INV10's reading: every run in an active state (running, gating, collecting, fixing) with whether its
 * latest attempt records a worktree and a host, and one batched existence answer for the recorded ones.
 * A parked or terminal run is not read. A run whose open intent is a prepare or dispatch step opened within
 * the last 30 minutes is not read either: its worktree is being created or moved, so it cannot be judged yet.
 * Any other open intent, or an older one, does not hide a missing worktree. An attempt that cannot be read, or an existence answer that
 * does not come back one-for-one, is `unknown` for that run, never present and never absent. Any store that
 * is unreadable makes the whole reading `{ unavailable: true }`. Never throws.
 */
export async function readInvariantActiveRunWorktrees(
  deps: InvariantActiveRunWorktreeDeps,
  deadlineMs: number,
): Promise<readonly InvariantActiveRunWorktree[] | { readonly unavailable: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!(deadlineMs > 0)) return UNAVAILABLE;
    const timeout = new Promise<typeof UNAVAILABLE>((resolve) => {
      timer = setTimeout(() => resolve(UNAVAILABLE), deadlineMs);
    });
    const work = collectActiveRunWorktrees(deps).catch(() => UNAVAILABLE);
    return await Promise.race([work, timeout]);
  } catch {
    return UNAVAILABLE;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function collectActiveRunWorktrees(
  deps: InvariantActiveRunWorktreeDeps,
): Promise<readonly InvariantActiveRunWorktree[] | typeof UNAVAILABLE> {
  const listed = denseArray(await deps.runRepo.list(), 100_000);
  if (listed === null || listed.length > INVARIANT_RUN_STORE_MAX_RUNS) return UNAVAILABLE;
  const runs: { runId: string; parked: boolean; latestAttemptId?: string }[] = [];
  for (const record of listed) {
    const runId = ownValue(record, 'runId');
    if (typeof runId !== 'string' || !RUN_ID.test(runId)) return UNAVAILABLE;
    const parked = ownValue(record, 'parked');
    const attemptIds = ownValue(record, 'attemptIds');
    const last = Array.isArray(attemptIds) ? Object.getOwnPropertyDescriptor(attemptIds, attemptIds.length - 1)?.value : undefined;
    runs.push({
      runId,
      parked: parked !== null && parked !== undefined,
      ...(typeof last === 'string' && ATTEMPT_ID.test(last) ? { latestAttemptId: last } : {}),
    });
  }
  const journals = await readJournals(deps, runs.map((run) => run.runId));
  if (journals === null) return UNAVAILABLE;
  const active: { run: (typeof runs)[number]; state: string; enteredAtIso: string }[] = [];
  for (const run of runs) {
    const entries = denseArray(journals.get(run.runId), 100_000);
    if (entries === null) return UNAVAILABLE;
    const conduct = latestConduct(entries);
    if (conduct === 'malformed') return UNAVAILABLE;
    if (conduct === null || run.parked || !isPhantomGuardState(conduct.state)) continue;
    // INV10: a run whose worktree is being created or moved (an open, recent prepare or dispatch intent) is not
    // judged yet. Any other open intent still counts an absent worktree. A pending-intent read that throws makes
    // the whole reading unavailable.
    let hidden: boolean;
    try {
      const pending = laneRunJournalPendingIntent(entries as readonly LaneRunJournalEntryRecord[], run.runId);
      hidden = pending !== null && pendingIntentHidesWorktree(entries as readonly LaneRunJournalEntryRecord[], pending, (deps.nowMs ?? Date.now)());
    } catch {
      return UNAVAILABLE;
    }
    if (hidden) continue;
    if (active.length >= INVARIANT_RUN_FACTS_MAX_RUNS) return UNAVAILABLE;
    active.push({ run, state: conduct.state, enteredAtIso: conduct.recordedAtIso });
  }
  const readings: InvariantActiveRunWorktree[] = [];
  const requests: WorktreeExistenceRequest[] = [];
  const requestIndex: number[] = [];
  for (const entry of active) {
    let hasPlacement = false;
    let unreadable = false;
    if (entry.run.latestAttemptId !== undefined) {
      try {
        const attempt = await deps.attemptRepo.findAttemptById(entry.run.latestAttemptId);
        if (attempt === null || typeof attempt !== 'object') {
          unreadable = true;
        } else if (
          runnerHasHostName(attempt.runner) &&
          attempt.runner !== null &&
          attempt.runner !== undefined &&
          typeof attempt.worktreePath === 'string' &&
          attempt.worktreePath.trim() !== ''
        ) {
          hasPlacement = true;
          requestIndex.push(readings.length);
          requests.push({ runner: attempt.runner, worktreePath: attempt.worktreePath });
        }
      } catch {
        unreadable = true;
      }
    }
    readings.push({
      runId: entry.run.runId,
      state: entry.state,
      enteredAtIso: entry.enteredAtIso,
      hasPlacement: hasPlacement || unreadable,
      ...(unreadable ? { existence: 'unknown' as const } : {}),
    });
  }
  if (requests.length > 0) {
    let answers: unknown = [];
    try {
      answers = await deps.worktreeExistence.probeExistence(requests);
    } catch {
      answers = [];
    }
    for (let i = 0; i < requestIndex.length; i += 1) {
      const answer = Array.isArray(answers) && answers.length === requests.length ? (answers as unknown[])[i] : undefined;
      const at = requestIndex[i] as number;
      readings[at] = {
        ...(readings[at] as InvariantActiveRunWorktree),
        existence: answer === 'present' || answer === 'absent' ? answer : 'unknown',
      };
    }
  }
  return readings;
}

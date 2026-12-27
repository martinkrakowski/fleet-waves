/**
 * Gate-job directory sweep (the cleanup the detached gate jobs never had): a finished job directory is removed
 * from its host only when its `exit` file is older than the retention AND no live run's gate job key hash
 * names it; a dead no-exit directory (no live pid, deadline past the retention) is removed the same way. A run
 * is live unless its journal says terminal (a parked run is live). The live set is read first and any doubt
 * about it (an unreadable store or journal, a malformed record, an over-large set) cancels the sweep: it never
 * removes on a guess. The host script refuses symlinks and never touches a job whose pid is alive.
 *
 * Shared hosts: a job directory records a run id in its `meta`, and one that names a run this installation
 * does not know belongs to another installation and is never removed. The gate adapter records
 * `sha256('gate-run:' + gateJobKey)` there, so the known set is every run id the run store holds plus that
 * hash for every gate evaluation (every accept entry) of every attempt of every stored run, terminal ones
 * included. Counts only, never a path, a key or a run id.
 */

import { createHash } from 'node:crypto';
import { types } from 'node:util';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutionJournalPort } from '../../application/ports/out/ExecutionJournalPort.out-port.js';
import { gateJobKey } from '../../domain/execution-records.js';
import {
  DetachedGateJobs,
  gateJobKeyHash,
  SWEEP_MAX_KNOWN_RUN_IDS,
  type DetachedGateJobsOptions,
} from './DetachedGateJobs.helper.js';
import {
  INVARIANT_RUN_STORE_MAX_RUNS,
  latestGateJobKey,
  readLiveRunAttemptIds,
  type InvariantRunFactsDeps,
} from './InvariantRunParkProbe.helper.js';

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The most journal entries one sweep takes; over it the sweep is refused. */
const SWEEP_MAX_JOURNAL_REFS = 5_000_000;
const ACCEPT_ENTRY_ID = /^(.+?):accept:([0-9a-f]{40}|[0-9a-f]{64})(?:\/g(\d{1,2}))?:/;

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

/** The run id the gate adapter records in a job's `meta` for one gate job key. */
function gateRunId(key: string): string {
  return createHash('sha256').update('gate-run:' + key).digest('hex');
}

/**
 * Every gate job key an attempt's journal names: one per accept entry (`<attemptId>:accept:<head>[/g<N>]:<step>`).
 * An entry that does not parse is skipped: it adds no known run id, so its job can only be kept.
 */
function allGateJobKeys(entries: readonly unknown[], attemptId: string): readonly string[] {
  const keys = new Set<string>();
  for (const entry of entries) {
    const id = ownValue(entry, 'id');
    if (typeof id !== 'string' || !id.startsWith(attemptId + ':accept:')) continue;
    const match = ACCEPT_ENTRY_ID.exec(id);
    if (match === null || match[1] !== attemptId) continue;
    keys.add(gateJobKey(attemptId, match[2] as string, match[3] === undefined ? 0 : Number(match[3])));
  }
  return [...keys];
}

export interface GateJobSweeperDeps {
  readonly runRepo: InvariantRunFactsDeps['runRepo'];
  readonly runJournal: InvariantRunFactsDeps['runJournal'];
  readonly executionJournal: Pick<ExecutionJournalPort, 'listJournalEntriesForAttempt' | 'listJournalEntryRefs'>;
  /** The gate hosts to sweep, resolved at call time. */
  readonly hostExecutors: () => readonly CommandExecutorPort[];
  readonly gateJobs?: DetachedGateJobsOptions;
}

export interface GateJobSweepRequest {
  readonly retentionDays: number;
  readonly maxRemovals: number;
  readonly dryRun: boolean;
  /** Per-call budget for each journal read and each host call. The whole sweep is bounded by four times it. */
  readonly timeoutMs?: number;
  /** Asked before each host pass; false (the caller's lease is gone) ends the sweep with nothing removed there. */
  readonly keepGoing?: () => Promise<boolean>;
}

export type GateJobSweepSummary =
  | {
      readonly outcome: 'swept';
      readonly dryRun: boolean;
      readonly hosts: number;
      readonly hostsFailed: number;
      /** Hosts that could not keep their resume record. */
      readonly cursorUnsaved: number;
      readonly examined: number;
      readonly removed: number;
      /** Of `removed`: dead directories that had no `exit` file. */
      readonly removedNoExit: number;
      readonly keptLive: number;
      readonly keptYoung: number;
      readonly keptNoExit: number;
      readonly refused: number;
      readonly capped: boolean;
    }
  | { readonly outcome: 'unknown'; readonly reason: 'bad-request' | 'live-set-unreadable' | 'live-entry-malformed' | 'known-set-over-cap' | 'no-hosts' | 'timeout' | 'lease-lost' };

export class GateJobSweeper {
  constructor(private readonly deps: GateJobSweeperDeps) {}

  /** One sweep. Never throws. */
  async sweep(request: GateJobSweepRequest): Promise<GateJobSweepSummary> {
    try {
      const { retentionDays, maxRemovals } = request;
      if (
        !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365 ||
        !Number.isInteger(maxRemovals) || maxRemovals < 1 || maxRemovals > 5000
      ) {
        return { outcome: 'unknown', reason: 'bad-request' };
      }
      const timeoutMs = request.timeoutMs ?? 30_000;
      // The sweep ends itself: past this time no further read or host pass starts, whatever the caller still waits for.
      const deadlineMs = Date.now() + timeoutMs * 4;
      const sets = await this.readSets(timeoutMs, deadlineMs);
      if (sets === 'timeout') return { outcome: 'unknown', reason: 'timeout' };
      if (sets === 'over-cap') return { outcome: 'unknown', reason: 'known-set-over-cap' };
      if (sets === null) return { outcome: 'unknown', reason: 'live-set-unreadable' };
      if (sets === 'malformed-live-entry') return { outcome: 'unknown', reason: 'live-entry-malformed' };
      const executors = this.deps.hostExecutors();
      if (executors.length === 0) return { outcome: 'unknown', reason: 'no-hosts' };
      const total = { examined: 0, removed: 0, removedNoExit: 0, keptLive: 0, keptYoung: 0, keptNoExit: 0, refused: 0 };
      let hostsFailed = 0;
      let cursorUnsaved = 0;
      let capped = false;
      let left = maxRemovals;
      for (const [index, executor] of executors.entries()) {
        if (left <= 0) {
          capped = true;
          break;
        }
        if (Date.now() >= deadlineMs) return { outcome: 'unknown', reason: 'timeout' };
        if (request.keepGoing !== undefined && !(await request.keepGoing())) {
          return { outcome: 'unknown', reason: 'lease-lost' };
        }
        const result = await new DetachedGateJobs(executor, this.deps.gateJobs).sweepFinished({
          retentionSeconds: retentionDays * 86_400,
          // An even share of what is left, so one host's backlog never takes the whole bound from the next.
          maxRemovals: Math.ceil(left / (executors.length - index)),
          dryRun: request.dryRun,
          liveKeyHashes: sets.liveKeyHashes,
          knownRunIds: sets.knownRunIds,
          timeoutMs,
        });
        if (!result.ok) {
          hostsFailed += 1;
          continue;
        }
        if (result.cursorUnsaved === true) cursorUnsaved += 1;
        total.examined += result.examined;
        total.removed += result.removed;
        total.removedNoExit += result.removedNoExit;
        total.keptLive += result.keptLive;
        total.keptYoung += result.keptYoung;
        total.keptNoExit += result.keptNoExit;
        total.refused += result.refused;
        left -= result.removed;
        capped = capped || result.capped;
      }
      return {
        outcome: 'swept',
        dryRun: request.dryRun,
        hosts: executors.length,
        hostsFailed,
        cursorUnsaved,
        capped,
        ...total,
      };
    } catch {
      return { outcome: 'unknown', reason: 'live-set-unreadable' };
    }
  }

  /**
   * The key hashes of every live run's gate jobs and every run id this installation knows (the stored run ids and
   * the gate run id of every gate evaluation of every stored attempt). null when either set cannot be trusted
   * whole (an unreadable store or journal, a malformed record), 'malformed-live-entry' when a live attempt's journal
   * was read but holds an accept entry that cannot be keyed, 'over-cap' when the known set is larger than a
   * sweep takes, 'timeout' when it ran out of time. Only live attempts are read one by one; the ids of the others come from ONE read of the whole
   * journal (a store without that read is read per attempt), because a per-attempt read of every stored attempt
   * takes longer than the sweep's budget.
   */
  private async readSets(
    timeoutMs: number,
    deadlineMs: number,
  ): Promise<{ readonly liveKeyHashes: readonly string[]; readonly knownRunIds: readonly string[] } | null | 'timeout' | 'over-cap' | 'malformed-live-entry'> {
    // The initial live read is raced on THIS pass's own budget, so a read that outlasts it is a timeout,
    // not an unreadable set: `readLiveRunAttemptIds` cannot distinguish the two, so it runs against the
    // whole sweep deadline and the earlier `withinMs` boundary decides the reason.
    const live = await withinMs(
      readLiveRunAttemptIds(this.deps, Math.max(1, deadlineMs - Date.now())),
      Math.max(1, Math.min(timeoutMs, deadlineMs - Date.now())),
    );
    if (live === TIMED_OUT) return 'timeout';
    if ('unavailable' in live) return null;
    if (Date.now() >= deadlineMs) return 'timeout';
    let listed: readonly unknown[] | null;
    try {
      const read = await withinMs(
        Promise.resolve().then(() => this.deps.runRepo.list()),
        Math.max(1, Math.min(timeoutMs, deadlineMs - Date.now())),
      );
      if (read === TIMED_OUT) return 'timeout';
      listed = denseArray(read, INVARIANT_RUN_STORE_MAX_RUNS);
    } catch {
      return null;
    }
    if (listed === null) return null;
    const known = new Set<string>();
    const attemptIds = new Set<string>(live.attemptIds);
    for (const record of listed) {
      const runId = ownValue(record, 'runId');
      if (typeof runId !== 'string' || !RUN_ID.test(runId)) return null;
      known.add(runId);
      const attempts = denseArray(ownValue(record, 'attemptIds'), 256);
      if (attempts === null) return null;
      for (const attemptId of attempts) {
        if (typeof attemptId !== 'string' || !ATTEMPT_ID.test(attemptId)) return null;
        attemptIds.add(attemptId);
      }
      if (known.size > SWEEP_MAX_KNOWN_RUN_IDS) return 'over-cap';
    }
    const liveAttempts = new Set<string>(live.attemptIds);
    const journal = this.deps.executionJournal;
    const byAttempt = new Map<string, unknown[]>();
    const bulk = typeof journal.listJournalEntryRefs === 'function';
    if (bulk) {
      try {
        const read = await withinMs(
          Promise.resolve().then(() => journal.listJournalEntryRefs!(attemptIds)),
          Math.max(1, Math.min(timeoutMs, deadlineMs - Date.now())),
        );
        if (read === TIMED_OUT) return 'timeout';
        const refs = denseArray(read, SWEEP_MAX_JOURNAL_REFS);
        if (refs === null) return null;
        for (const ref of refs) {
          const attemptId = ownValue(ref, 'attemptId');
          if (typeof attemptId !== 'string') return null;
          const list = byAttempt.get(attemptId);
          if (list === undefined) byAttempt.set(attemptId, [ref]);
          else list.push(ref);
        }
      } catch {
        return null;
      }
    }
    const hashes = new Set<string>();
    for (const attemptId of attemptIds) {
      if (Date.now() >= deadlineMs) return 'timeout';
      let entries: readonly unknown[] | null = byAttempt.get(attemptId) ?? [];
      // A live attempt's latest gate key is always read from its own journal, with the recorded times.
      if (!bulk || liveAttempts.has(attemptId)) {
        try {
          const read = await withinMs(
            Promise.resolve().then(() => journal.listJournalEntriesForAttempt(attemptId)),
            Math.max(1, Math.min(timeoutMs, deadlineMs - Date.now())),
          );
          if (read === TIMED_OUT) return 'timeout';
          entries = denseArray(read, 100_000);
        } catch {
          return null;
        }
      }
      if (entries === null) return null;
      if (liveAttempts.has(attemptId)) {
        const key = latestGateJobKey(entries, attemptId);
        if (key === 'malformed') return 'malformed-live-entry';
        if (key !== null) hashes.add(gateJobKeyHash(key));
      }
      // An accept entry that cannot be read names no known run id: its job directory is only ever kept, never removed.
      for (const key of allGateJobKeys(entries, attemptId)) {
        known.add(gateRunId(key));
        if (known.size > SWEEP_MAX_KNOWN_RUN_IDS) return 'over-cap';
      }
    }
    return { liveKeyHashes: [...hashes], knownRunIds: [...known] };
  }
}

const TIMED_OUT = Symbol('timed-out');

/** The promise's value, or TIMED_OUT when it has not settled in `ms` (the read itself is not cancelled; the caller stops using it). */
async function withinMs<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

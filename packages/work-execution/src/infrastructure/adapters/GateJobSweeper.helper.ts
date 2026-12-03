/**
 * Gate-job directory sweep (the cleanup the detached gate jobs never had): a finished job directory is removed
 * from its host only when its `exit` file is older than the retention AND no live run's gate job key hash
 * names it. A run is live unless its journal says terminal (a parked run is live). The live set is read
 * first and any doubt about it (an unreadable store or journal, a malformed record, an over-large set)
 * cancels the sweep: it never removes on a guess. The host script refuses symlinks and never touches a
 * directory without an `exit` file. Counts only, never a path or a key.
 */

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutionJournalPort } from '../../application/ports/out/ExecutionJournalPort.out-port.js';
import { DetachedGateJobs, gateJobKeyHash, type DetachedGateJobsOptions } from './DetachedGateJobs.helper.js';
import {
  latestGateJobKey,
  readLiveRunAttemptIds,
  type InvariantRunFactsDeps,
} from './InvariantRunParkProbe.helper.js';

export interface GateJobSweeperDeps {
  readonly runRepo: InvariantRunFactsDeps['runRepo'];
  readonly runJournal: InvariantRunFactsDeps['runJournal'];
  readonly executionJournal: Pick<ExecutionJournalPort, 'listJournalEntriesForAttempt'>;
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
      readonly examined: number;
      readonly removed: number;
      readonly keptLive: number;
      readonly keptYoung: number;
      readonly keptNoExit: number;
      readonly refused: number;
      readonly capped: boolean;
    }
  | { readonly outcome: 'unknown'; readonly reason: 'bad-request' | 'live-set-unreadable' | 'no-hosts' | 'timeout' | 'lease-lost' };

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
      const live = await this.liveKeyHashes(timeoutMs, deadlineMs);
      if (live === 'timeout') return { outcome: 'unknown', reason: 'timeout' };
      if (live === null) return { outcome: 'unknown', reason: 'live-set-unreadable' };
      const executors = this.deps.hostExecutors();
      if (executors.length === 0) return { outcome: 'unknown', reason: 'no-hosts' };
      const total = { examined: 0, removed: 0, keptLive: 0, keptYoung: 0, keptNoExit: 0, refused: 0 };
      let hostsFailed = 0;
      let capped = false;
      let left = maxRemovals;
      for (const executor of executors) {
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
          maxRemovals: left,
          dryRun: request.dryRun,
          liveKeyHashes: live,
          timeoutMs,
        });
        if (!result.ok) {
          hostsFailed += 1;
          continue;
        }
        total.examined += result.examined;
        total.removed += result.removed;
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
        capped,
        ...total,
      };
    } catch {
      return { outcome: 'unknown', reason: 'live-set-unreadable' };
    }
  }

  /** The key hashes of every live run's gate jobs; null when the set cannot be trusted whole, 'timeout' when it ran out of time. */
  private async liveKeyHashes(timeoutMs: number, deadlineMs: number): Promise<readonly string[] | null | 'timeout'> {
    const attempts = await readLiveRunAttemptIds(this.deps, timeoutMs);
    if ('unavailable' in attempts) return null;
    const hashes = new Set<string>();
    for (const attemptId of attempts.attemptIds) {
      if (Date.now() >= deadlineMs) return 'timeout';
      let entries: readonly unknown[];
      try {
        const read = await withinMs(
          this.deps.executionJournal.listJournalEntriesForAttempt(attemptId),
          Math.max(1, Math.min(timeoutMs, deadlineMs - Date.now())),
        );
        if (read === TIMED_OUT) return 'timeout';
        entries = read;
      } catch {
        return null;
      }
      const key = latestGateJobKey(entries, attemptId);
      if (key === 'malformed') return null;
      if (key !== null) hashes.add(gateJobKeyHash(key));
    }
    return [...hashes];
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

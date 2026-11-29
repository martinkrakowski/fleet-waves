// Implemented for lane FC8I (plan FC-8.8).
/**
 * InMemoryRunClaimAdapter implements RunClaimPort in-process with in-memory
 * `SKIP LOCKED` arbitration: no persistence, no clock read (every `nowIso`
 * is an explicit input), no randomness. It never throws on hostile input —
 * it refuses with a typed reason — and it never lets two claimers hold the
 * same run. Claim ids are single-use for the life of the adapter. Its state
 * is private to one instance: arbitration across instances or processes needs
 * a durable adapter behind the same port. Every untrusted input is validated by the pure domain readers
 * with `types.isProxy` from `node:util` passed as the separate positional
 * detector parameter, so no getter and no Proxy `get` trap ever runs.
 */

import * as types from 'node:util/types';

import {
  MAX_CLAIM_QUEUE_RUNS,
  readQueuedRun,
  readQueuedRuns,
  readReleaseClaimRequest,
  readRunClaimRequest,
  selectNextClaimableRun,
  type ActiveRunClaim,
  type ClaimResult,
  type QueuedRunCandidate,
  type QueuedRunRead,
  type QueuedRunsRead,
  type ReleaseClaimResult,
  type RunClaimRecord,
} from '../../domain/run-claim.js';
import type { RunClaimPort } from '../../application/ports/out/RunClaimPort.out-port.js';

/** The result of enqueuing runs: enqueued with a count, or a typed refusal. */
export type EnqueueRunsResult =
  | { readonly outcome: 'enqueued'; readonly count: number }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-run' | 'too-many-runs' };

/** The result of enqueuing one run: enqueued, or a typed refusal. */
export type EnqueueRunResult =
  | { readonly outcome: 'enqueued' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-run' | 'too-many-runs' };

/** One active claim held in memory, with its expiry in epoch milliseconds. */
interface HeldClaim {
  readonly runId: string;
  readonly claimerId: string;
  readonly queuePosition: number;
  readonly claimedAtIso: string;
  readonly expiresAtMs: number;
}

export class InMemoryRunClaimAdapter implements RunClaimPort {
  private readonly runs: QueuedRunCandidate[] = [];
  private readonly claimsByClaimId = new Map<string, HeldClaim>();
  /**
   * Claim ids that have ended (released or lapsed). A claim id is single-use:
   * a release carries no token beyond (claimId, claimerId), so reusing an id
   * would let a late release from a previous holder end a newer claim.
   */
  private readonly retiredClaimIds = new Set<string>();

  /**
   * Replace the whole queued-run list with the validated candidates. The
   * queue is not cleared on a refusal: a refused enqueue leaves the prior
   * queue intact and mutates nothing.
   */
  enqueueRuns(runs: unknown): EnqueueRunsResult {
    const read: QueuedRunsRead = readQueuedRuns(runs, types.isProxy);
    if (!read.ok) {
      return { outcome: 'refused', reason: read.reason };
    }
    this.runs.length = 0;
    for (const run of read.runs) {
      this.runs.push(run);
    }
    return { outcome: 'enqueued', count: read.runs.length };
  }

  /**
   * Append one validated run to the queue; a refusal appends nothing. The
   * hard `MAX_CLAIM_QUEUE_RUNS` cap also applies here: repeated single-run
   * enqueues can never push the queue past the cap, so arbitration stays
   * bounded.
   */
  enqueueRun(run: unknown): EnqueueRunResult {
    if (this.runs.length >= MAX_CLAIM_QUEUE_RUNS) {
      return { outcome: 'refused', reason: 'too-many-runs' };
    }
    const read: QueuedRunRead = readQueuedRun(run, types.isProxy);
    if (!read.ok) {
      return { outcome: 'refused', reason: 'invalid-run' };
    }
    this.runs.push(read.run);
    return { outcome: 'enqueued' };
  }

  /** The active claims as the domain `ActiveRunClaim` view (expiry in ms). */
  private activeClaims(): ActiveRunClaim[] {
    const active: ActiveRunClaim[] = [];
    for (const [claimId, claim] of this.claimsByClaimId) {
      active.push({ claimId, runId: claim.runId, expiresAtMs: claim.expiresAtMs });
    }
    return active;
  }

  /** Delete every claim whose lease has lapsed at `nowMs`. */
  private expireLapsedClaims(nowMs: number): void {
    for (const [claimId, claim] of this.claimsByClaimId) {
      if (claim.expiresAtMs <= nowMs) {
        this.claimsByClaimId.delete(claimId);
        this.retiredClaimIds.add(claimId);
      }
    }
  }

  async claim(request: unknown): Promise<ClaimResult> {
    try {
      const read = readRunClaimRequest(request, types.isProxy);
      if (!read.ok) {
        return { outcome: 'refused', reason: read.reason };
      }
      const { claimerId, claimId, nowIso, ttlMs } = read.request;
      const nowMs = Date.parse(nowIso);

      // Expire lapsed claims BEFORE the duplicate-claim-id check, so an
      // expired claim never blocks the reuse of its claimId.
      this.expireLapsedClaims(nowMs);

      if (this.claimsByClaimId.has(claimId) || this.retiredClaimIds.has(claimId)) {
        return { outcome: 'refused', reason: 'duplicate-claim-id' };
      }

      // SKIP LOCKED: the lowest queuePosition run holding no unexpired claim.
      const selected = selectNextClaimableRun(this.runs, this.activeClaims(), nowMs);
      if (selected === null) {
        return { outcome: 'empty' };
      }

      // Synchronous in-process record before returning: no other claimer can
      // observe the run as claimable in between.
      this.claimsByClaimId.set(claimId, {
        runId: selected.runId,
        claimerId,
        queuePosition: selected.queuePosition,
        claimedAtIso: nowIso,
        expiresAtMs: nowMs + ttlMs,
      });
      const claim: RunClaimRecord = Object.freeze({
        claimId,
        runId: selected.runId,
        claimerId,
        queuePosition: selected.queuePosition,
        claimedAtIso: nowIso,
        expiresAtIso: new Date(nowMs + ttlMs).toISOString(),
      });
      return { outcome: 'claimed', claim };
    } catch {
      // An unexpected internal failure is a typed refusal, never a throw and
      // never a synthetic claim.
      return { outcome: 'refused', reason: 'invalid-request' };
    }
  }

  async release(request: unknown): Promise<ReleaseClaimResult> {
    try {
      const read = readReleaseClaimRequest(request, types.isProxy);
      if (!read.ok) {
        return { outcome: 'refused', reason: read.reason };
      }
      const { claimId, claimerId, nowIso } = read.request;
      const nowMs = Date.parse(nowIso);
      const claim = this.claimsByClaimId.get(claimId);
      if (claim === undefined || claim.claimerId !== claimerId) {
        return { outcome: 'not-found' };
      }
      this.claimsByClaimId.delete(claimId);
      this.retiredClaimIds.add(claimId);
      if (claim.expiresAtMs <= nowMs) {
        return { outcome: 'expired' };
      }
      return { outcome: 'released', claimId, runId: claim.runId };
    } catch {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
  }
}

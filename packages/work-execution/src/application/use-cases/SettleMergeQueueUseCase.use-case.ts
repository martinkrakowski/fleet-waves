/**
 * Bounded settlement of live merge-queue rows whose pull request is proven
 * `merged` or `closed` on the forge. Every pass reads at most
 * `MAX_SETTLE_READS_PER_PASS` pull requests, rotates its starting row from the
 * clock alone, and only persists transitions backed by a complete forge
 * observation. Never mutates a row on an open, unread or erroring read.
 */

import type { IsProxy } from '@fleet/shared';

import { computeCallBudget } from '../../domain/daemon-tick.js';
import type { DaemonCallBudgetDecision } from '../../domain/daemon-tick.js';
import { MERGE_QUEUE_ORDER_CAP, isMergeHex40 } from '../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../domain/merge-queue-records.js';
import {
  DEFAULT_SETTLE_READS_PER_PASS,
  decideLiveQueueSettlement,
  selectLiveEntriesForSettlement,
  spreadTurn,
} from '../../domain/merge-queue-settle.js';
import type { MergeQueuePrObservation, MergeQueueSettlementDecision } from '../../domain/merge-queue-settle.js';
import type { MergeTransitionDecision } from '../../domain/merge-pass-transitions.js';
import type { ForgeMergeReadPort, ReadForgeMergeResult } from '../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../ports/out/MergeQueueRepositoryPort.out-port.js';

const NORMAL_CALL_TIMEOUT_MS = 30_000;
const MINUTE_MS = 60_000;

export interface SettleMergeQueueDependencies {
  readonly queue: Pick<MergeQueueRepositoryPort, 'listMergeEntries' | 'applyMergeTransition'>;
  readonly forge: Pick<ForgeMergeReadPort, 'readForgeMerge'>;
  readonly nowIso: () => string;
  readonly isProxy: IsProxy;
}

export interface SettleMergeQueueRequest {
  readonly deadlineIso: string;
  readonly maxReadsPerPass?: number;
  readonly repository?: { readonly owner: string; readonly repo: string };
  /**
   * Asked before the first read and again directly before every write; true, or a throw, ends the
   * settlement as `refused` / `halted` with nothing further written. Absent asks nothing.
   */
  readonly isHalted?: () => Promise<boolean>;
}

export interface SettleMergeQueueResult {
  readonly outcome: 'completed' | 'budget-exhausted' | 'refused';
  readonly reasonCode: string | null;
  readonly checked: number;
  readonly settledMerged: number;
  readonly settledClosed: number;
  readonly kept: number;
  readonly writeConflicts: number;
}

interface SettleCounts {
  checked: number;
  settledMerged: number;
  settledClosed: number;
  kept: number;
  writeConflicts: number;
}

function emptyCounts(): SettleCounts {
  return { checked: 0, settledMerged: 0, settledClosed: 0, kept: 0, writeConflicts: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalStringOrNull(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

/**
 * The three fields a settlement rests on, and the live head as the sign of a whole answer. The forge
 * adapter decodes and bounds the rest of its answer; nothing else of it is read here, so nothing else
 * can move a row. An answer for an unknown pull request is not `ok`, so its row stays. Anything off-contract is `unread` and changes nothing.
 */
function observationOf(answer: unknown): MergeQueuePrObservation {
  if (!isRecord(answer) || answer['outcome'] !== 'ok' || !isMergeHex40(answer['liveHeadSha'])) {
    return { kind: 'unread' };
  }
  const { prState, liveHeadSha: headOid, mergeCommitOid, mergedAtIso } = answer;
  if (prState === 'closed' || prState === 'open') {
    return { kind: prState };
  }
  if (prState !== 'merged' || !isOptionalStringOrNull(mergeCommitOid) || !isOptionalStringOrNull(mergedAtIso)) {
    return { kind: 'unread' };
  }
  return { kind: 'merged', headOid: headOid as string, mergeCommitOid: mergeCommitOid ?? null, mergedAtIso: mergedAtIso ?? null };
}

export class SettleMergeQueueUseCase {
  constructor(private readonly deps: SettleMergeQueueDependencies) {}

  async settleMergeQueue(request: SettleMergeQueueRequest): Promise<SettleMergeQueueResult> {
    const counts = emptyCounts();
    try {
      return await this.settle(request, counts);
    } catch {
      return { outcome: 'refused', reasonCode: 'settle-failed', ...counts };
    }
  }

  private async settle(request: SettleMergeQueueRequest, counts: SettleCounts): Promise<SettleMergeQueueResult> {
    const initialBudget = this.budget(request.deadlineIso);
    if (!initialBudget.allowed) {
      return { outcome: 'budget-exhausted', reasonCode: initialBudget.reason, ...counts };
    }
    if (await this.halted(request)) {
      return { outcome: 'refused', reasonCode: 'halted', ...counts };
    }
    const entries = await this.readQueue(request);
    if (entries === null) {
      return { outcome: 'refused', reasonCode: 'queue-unreadable', ...counts };
    }
    const turn = this.turn();
    const maxReads = request.maxReadsPerPass ?? DEFAULT_SETTLE_READS_PER_PASS;
    const selected = selectLiveEntriesForSettlement(entries, maxReads, turn);
    for (const entry of selected) {
      const readBudget = this.budget(request.deadlineIso);
      if (!readBudget.allowed) {
        return { outcome: 'budget-exhausted', reasonCode: readBudget.reason, ...counts };
      }
      counts.checked += 1;
      const observation = await this.readObservation(entry, request.deadlineIso);
      const decision = decideLiveQueueSettlement(entry, observation, this.deps.isProxy);
      if (decision.action === 'keep') {
        counts.kept += 1;
        continue;
      }
      if (await this.halted(request)) {
        return { outcome: 'refused', reasonCode: 'halted', ...counts };
      }
      await this.persist(entry, decision, request.deadlineIso, counts);
    }
    return { outcome: 'completed', reasonCode: null, ...counts };
  }

  /** Fail closed: a halt state that cannot be read counts as halted. */
  private async halted(request: SettleMergeQueueRequest): Promise<boolean> {
    if (request.isHalted === undefined) {
      return false;
    }
    try {
      return (await request.isHalted()) !== false;
    } catch {
      return true;
    }
  }

  private budget(deadlineIso: string): DaemonCallBudgetDecision {
    try {
      return computeCallBudget({
        nowIso: this.deps.nowIso(),
        deadlineIso,
        normalTimeoutMs: NORMAL_CALL_TIMEOUT_MS,
      });
    } catch {
      return { allowed: false, reason: 'invalid-budget', remainingMs: 0 };
    }
  }

  /** No stored cursor: the minute of the clock alone, spread, chooses the starting place. */
  private turn(): number {
    try {
      return spreadTurn(Math.floor(Date.parse(this.deps.nowIso()) / MINUTE_MS));
    } catch {
      return 0;
    }
  }

  private async readQueue(request: SettleMergeQueueRequest): Promise<readonly MergeQueueEntryRecord[] | null> {
    try {
      const query = request.repository === undefined
        ? { deadlineIso: request.deadlineIso }
        : { repository: request.repository, deadlineIso: request.deadlineIso };
      const entries = await this.deps.queue.listMergeEntries(query);
      if (this.deps.isProxy(entries) || !Array.isArray(entries) || entries.length > MERGE_QUEUE_ORDER_CAP) {
        return null;
      }
      return entries;
    } catch {
      return null;
    }
  }

  private async readObservation(
    entry: MergeQueueEntryRecord,
    deadlineIso: string,
  ): Promise<MergeQueuePrObservation> {
    try {
      const answer: ReadForgeMergeResult = await this.deps.forge.readForgeMerge({
        repository: entry.repository,
        pullRequestNumber: entry.pullRequest,
        headSha: entry.headOid,
        requiredContexts: [],
        nowIso: this.deps.nowIso(),
        deadlineIso,
      });
      if (this.deps.isProxy(answer)) {
        return { kind: 'unread' };
      }
      return observationOf(answer);
    } catch {
      return { kind: 'unread' };
    }
  }

  private async persist(
    entry: MergeQueueEntryRecord,
    decision: Extract<MergeQueueSettlementDecision, { action: 'settle' }>,
    deadlineIso: string,
    counts: SettleCounts,
  ): Promise<void> {
    let applied: MergeTransitionDecision;
    try {
      applied = await this.deps.queue.applyMergeTransition({
        entryId: entry.entryId,
        expectedRevision: entry.revision,
        next: decision.nextRecord,
        successor: null,
        deadlineIso,
      });
    } catch {
      counts.writeConflicts += 1;
      return;
    }
    if (applied === null || typeof applied !== 'object' || applied.outcome !== 'applied') {
      counts.writeConflicts += 1;
      return;
    }
    if (decision.targetState === 'merged') {
      counts.settledMerged += 1;
    } else {
      counts.settledClosed += 1;
    }
  }
}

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

const PR_STATES: readonly unknown[] = ['open', 'merged', 'closed'];
const MERGE_STATES: readonly unknown[] = ['clean', 'behind', 'blocked', 'unknown'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalStringOrNull(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function isWellFormedContext(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const createdAtIso = value['createdAtIso'];
  return (
    typeof value['name'] === 'string' &&
    typeof value['state'] === 'string' &&
    value['state'].length > 0 &&
    typeof value['isGreen'] === 'boolean' &&
    (value['creatorLogin'] === null || typeof value['creatorLogin'] === 'string') &&
    isOptionalStringOrNull(createdAtIso)
  );
}

function isWellFormedOkRead(answer: Record<string, unknown>): boolean {
  const contexts = answer['contexts'];
  const unresolvedThreads = answer['unresolvedThreads'];
  return (
    PR_STATES.includes(answer['prState']) &&
    isMergeHex40(answer['liveHeadSha']) &&
    MERGE_STATES.includes(answer['mergeState']) &&
    isOptionalStringOrNull(answer['mergedAtIso']) &&
    isOptionalStringOrNull(answer['mergeCommitOid']) &&
    (answer['baseRef'] === undefined || typeof answer['baseRef'] === 'string') &&
    Array.isArray(contexts) &&
    contexts.every(isWellFormedContext) &&
    (unresolvedThreads === 'unknown' ||
      (Number.isSafeInteger(unresolvedThreads) && (unresolvedThreads as number) >= 0))
  );
}

/** Read the closed set of PR states from a complete answer; anything else is `unread` and changes nothing. */
function observationOf(answer: unknown): MergeQueuePrObservation {
  if (!isRecord(answer) || answer['outcome'] !== 'ok' || !isWellFormedOkRead(answer)) {
    return { kind: 'unread' };
  }
  const prState = answer['prState'];
  if (prState === 'merged') {
    return {
      kind: 'merged',
      mergeCommitOid: (answer['mergeCommitOid'] as string | null | undefined) ?? null,
      mergedAtIso: (answer['mergedAtIso'] as string | null | undefined) ?? null,
    };
  }
  if (prState === 'closed') {
    return { kind: 'closed' };
  }
  if (prState === 'open') {
    return { kind: 'open' };
  }
  return { kind: 'unread' };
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
      await this.persist(entry, decision, request.deadlineIso, counts);
    }
    return { outcome: 'completed', reasonCode: null, ...counts };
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

  /** No stored cursor: the minute of the clock alone chooses the starting place. */
  private turn(): number {
    try {
      const minutes = Math.floor(Date.parse(this.deps.nowIso()) / MINUTE_MS);
      return Number.isSafeInteger(minutes) && minutes >= 0 ? minutes : 0;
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

/**
 * Bounded evaluation of pending stop-when rules. Every pass reads at most
 * `MAX_STOP_WHEN_CHECKS_PER_PASS` pull requests, rotates its starting rule from
 * the clock alone, and asks for a target action only when the forge proves the
 * condition pull request `merged`. An open, closed, unknown or unreadable read
 * leaves the rule pending and unchanged.
 *
 * The rule is marked fired after its action was accepted, never before: a
 * refused action or a crash between the two leaves it pending, and the next
 * pass asks again. A claim is taken before dispatch and released when the
 * action is refused; a rule already claimed or handled by another worker is
 * skipped without counting an action failure.
 *
 * Right before the action the claim is renewed by its token. The store does
 * that in one atomic step and only while the rule is pending and this very
 * claim is current and unexpired, so a worker that paused cannot act on a rule
 * that was cancelled or taken over in the meantime, and the action starts with
 * a full claim window. One gap remains: a worker that pauses between the
 * renewal and the action for longer than that window can still act late.
 * Nothing here can close it, so both actions must be idempotent: their ports
 * answer `already-draining` and `already-stopped` for a repeated request.
 * The caller runs one evaluation at a time, under the lease of the conductor
 * daemon.
 */

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { computeCallBudget } from '../../domain/daemon-tick.js';
import type { DaemonCallBudgetDecision } from '../../domain/daemon-tick.js';
import { spreadTurn } from '../../domain/merge-queue-settle.js';
import { readStopWhenRecord } from '../../domain/stop-when-records.js';
import type { StopWhenRecord } from '../../domain/stop-when-records.js';
import type { ForgeMergeReadPort } from '../ports/out/ForgeMergeReadPort.out-port.js';
import type {
  StopWhenRepositoryPort,
  StopWhenWriteResult,
} from '../ports/out/StopWhenRepositoryPort.out-port.js';

export const DEFAULT_STOP_WHEN_CHECKS_PER_PASS = 5;
export const MAX_STOP_WHEN_CHECKS_PER_PASS = 20;

const NORMAL_CALL_TIMEOUT_MS = 30_000;
const MINUTE_MS = 60_000;
const PLACEHOLDER_HEAD_SHA = '0'.repeat(40);
/** Claim refusals that mean another worker holds the rule, or that it needs no action any more. */
const HANDLED_ELSEWHERE: ReadonlySet<string> = new Set(['already-claimed', 'already-terminal', 'not-found']);

export interface EvaluateStopWhenDependencies {
  readonly stopWhenRepo: Pick<
    StopWhenRepositoryPort,
    'list' | 'claim' | 'renewClaim' | 'releaseClaim' | 'markFired'
  >;
  readonly forge: Pick<ForgeMergeReadPort, 'readForgeMerge'>;
  readonly requestDriverDrain: () => Promise<'drained' | 'already-draining' | 'refused'>;
  readonly requestRunStop: (runId: string) => Promise<'stopped' | 'already-stopped' | 'refused'>;
  readonly nowIso: () => string;
}

export interface EvaluateStopWhenRequest {
  readonly deadlineIso: string;
  readonly maxChecksPerPass?: number;
}

export interface EvaluateStopWhenResult {
  readonly outcome: 'completed' | 'budget-exhausted' | 'refused';
  readonly reasonCode: 'store-unreadable' | 'invalid-request' | null;
  readonly checked: number;
  readonly fired: number;
  readonly keptPending: number;
  readonly actionFailures: number;
  readonly skippedNotPending: number;
  readonly rereadUnreadable: number;
}

interface EvaluateStopWhenCounts {
  checked: number;
  fired: number;
  keptPending: number;
  actionFailures: number;
  skippedNotPending: number;
  rereadUnreadable: number;
}

function emptyCounts(): EvaluateStopWhenCounts {
  return {
    checked: 0,
    fired: 0,
    keptPending: 0,
    actionFailures: 0,
    skippedNotPending: 0,
    rereadUnreadable: 0,
  };
}

function isValidMaxChecks(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_STOP_WHEN_CHECKS_PER_PASS
  );
}

function comparePendingRecords(left: StopWhenRecord, right: StopWhenRecord): number {
  const byCreated = Date.parse(left.createdAtIso) - Date.parse(right.createdAtIso);
  if (byCreated !== 0) {
    return byCreated;
  }
  if (left.id < right.id) {
    return -1;
  }
  return left.id > right.id ? 1 : 0;
}

export class EvaluateStopWhenUseCase {
  constructor(private readonly deps: EvaluateStopWhenDependencies) {}

  async evaluate(request: EvaluateStopWhenRequest): Promise<EvaluateStopWhenResult> {
    const counts = emptyCounts();
    if (!isZonedIsoDateTime(request?.deadlineIso)) {
      return refusedResult('invalid-request', counts);
    }
    const requestedMax: unknown =
      request.maxChecksPerPass === undefined ? DEFAULT_STOP_WHEN_CHECKS_PER_PASS : request.maxChecksPerPass;
    if (!isValidMaxChecks(requestedMax)) {
      return refusedResult('invalid-request', counts);
    }
    if (!this.budget(request.deadlineIso).allowed) {
      return { outcome: 'budget-exhausted', reasonCode: null, ...counts };
    }
    const turn = this.turn();
    if (turn === null) {
      return { outcome: 'budget-exhausted', reasonCode: null, ...counts };
    }
    const pending = await this.readPending();
    if (pending === null) {
      return refusedResult('store-unreadable', counts);
    }
    const selected = this.selectPending(pending, requestedMax, turn);
    for (const record of selected) {
      if (!this.budget(request.deadlineIso).allowed) {
        return { outcome: 'budget-exhausted', reasonCode: null, ...counts };
      }
      counts.checked += 1;
      if (!(await this.isConditionMerged(record, request.deadlineIso))) {
        counts.keptPending += 1;
        continue;
      }
      const reread = await this.rereadPending(record.id);
      if (reread === 'not-pending') {
        counts.skippedNotPending += 1;
        continue;
      }
      if (reread === 'unreadable') {
        counts.rereadUnreadable += 1;
        continue;
      }
      await this.fire(record, counts);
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

  private async readPending(): Promise<readonly StopWhenRecord[] | null> {
    try {
      const records = await this.deps.stopWhenRepo.list();
      if (!Array.isArray(records)) {
        return null;
      }
      const pending = records.filter((record) => record.state === 'pending');
      pending.sort(comparePendingRecords);
      return pending;
    } catch {
      return null;
    }
  }

  /** No stored cursor: the minute of the clock alone, spread, chooses the starting place. */
  private selectPending(
    pending: readonly StopWhenRecord[],
    maxChecks: number,
    turn: number,
  ): readonly StopWhenRecord[] {
    if (pending.length === 0) {
      return [];
    }
    const start = turn % pending.length;
    const count = Math.min(maxChecks, pending.length);
    const selected: StopWhenRecord[] = [];
    for (let index = 0; index < count; index += 1) {
      selected.push(pending[(start + index) % pending.length]);
    }
    return selected;
  }

  private turn(): number | null {
    try {
      const parsed = Date.parse(this.deps.nowIso());
      if (!Number.isFinite(parsed)) {
        return null;
      }
      const minute = Math.floor(parsed / MINUTE_MS);
      if (!Number.isSafeInteger(minute) || minute < 0) {
        return null;
      }
      return spreadTurn(minute);
    } catch {
      return null;
    }
  }

  /**
   * A re-read of one rule after its forge read proved the condition merged:
   * `unreadable` when the store cannot be read, `not-pending` when the rule is
   * gone or no longer pending, `pending` when it may still be acted on.
   */
  private async rereadPending(id: string): Promise<'pending' | 'not-pending' | 'unreadable'> {
    try {
      const records = await this.deps.stopWhenRepo.list();
      if (!Array.isArray(records)) {
        return 'unreadable';
      }
      const current = records.find((record) => record.id === id);
      if (current === undefined || current.state !== 'pending') {
        return 'not-pending';
      }
      return 'pending';
    } catch {
      return 'unreadable';
    }
  }

  private async isConditionMerged(record: StopWhenRecord, deadlineIso: string): Promise<boolean> {
    try {
      const read = await this.deps.forge.readForgeMerge({
        repository: record.condition.repository,
        pullRequestNumber: record.condition.pullRequest,
        headSha: PLACEHOLDER_HEAD_SHA,
        requiredContexts: [],
        nowIso: this.deps.nowIso(),
        deadlineIso,
      });
      return read.outcome === 'ok' && read.prState === 'merged';
    } catch {
      return false;
    }
  }

  private async fire(record: StopWhenRecord, counts: EvaluateStopWhenCounts): Promise<void> {
    const claimed = await this.holdClaim(
      () => this.deps.stopWhenRepo.claim(record.id, this.deps.nowIso()),
      counts,
    );
    if (claimed === null) {
      return;
    }
    const claimToken = claimed.claimToken;
    if (typeof claimToken !== 'string' || claimToken.length === 0) {
      counts.actionFailures += 1;
      return;
    }
    const renewed = await this.holdClaim(
      () => this.deps.stopWhenRepo.renewClaim(record.id, claimToken, this.deps.nowIso()),
      counts,
    );
    if (renewed === null) {
      return;
    }
    if (!(await this.dispatch(record))) {
      await this.releaseClaim(record.id, claimToken);
      counts.actionFailures += 1;
      return;
    }
    if (!(await this.markFired(record.id))) {
      counts.actionFailures += 1;
      return;
    }
    counts.fired += 1;
  }

  /**
   * The saved result of one claim write, or null when the rule must not be
   * acted on. A rule that another worker holds, or that is finished or gone, is
   * skipped; any other answer, or a throw, counts as an action failure.
   */
  private async holdClaim(
    write: () => Promise<StopWhenWriteResult>,
    counts: EvaluateStopWhenCounts,
  ): Promise<Extract<StopWhenWriteResult, { outcome: 'saved' }> | null> {
    try {
      const result = await write();
      if (result.outcome === 'saved') {
        return result;
      }
      if (result.outcome === 'refused' && HANDLED_ELSEWHERE.has(result.reason)) {
        return null;
      }
    } catch {
      // Counted below: a claim that could not be written is not held.
    }
    counts.actionFailures += 1;
    return null;
  }

  /** A release failure never masks the refused action: the claim expires on its own. */
  private async releaseClaim(id: string, claimToken: string): Promise<void> {
    try {
      await this.deps.stopWhenRepo.releaseClaim(id, claimToken);
    } catch {
      return;
    }
  }

  private async dispatch(record: StopWhenRecord): Promise<boolean> {
    try {
      if (record.target.kind === 'driver') {
        const answer = await this.deps.requestDriverDrain();
        return answer === 'drained' || answer === 'already-draining';
      }
      const answer = await this.deps.requestRunStop(record.target.runId);
      return answer === 'stopped' || answer === 'already-stopped';
    } catch {
      return false;
    }
  }

  private async markFired(id: string): Promise<boolean> {
    try {
      const result = await this.deps.stopWhenRepo.markFired(id, this.deps.nowIso());
      if (
        result === null ||
        typeof result !== 'object' ||
        (result.outcome !== 'saved' && result.outcome !== 'duplicate')
      ) {
        return false;
      }
      const saved = readStopWhenRecord((result as { readonly record?: unknown }).record);
      if (!saved.ok || saved.record.id !== id || saved.record.state !== 'fired') {
        return false;
      }
      const records = await this.deps.stopWhenRepo.list();
      if (!Array.isArray(records)) {
        return false;
      }
      const current = records.find((entry) => entry.id === id);
      return current !== undefined && current.state === 'fired';
    } catch {
      return false;
    }
  }
}

function refusedResult(
  reasonCode: 'store-unreadable' | 'invalid-request',
  counts: EvaluateStopWhenCounts,
): EvaluateStopWhenResult {
  return { outcome: 'refused', reasonCode, ...counts };
}

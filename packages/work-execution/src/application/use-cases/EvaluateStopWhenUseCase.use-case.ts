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
 * skipped without counting an action failure. That is safe because a drain and
 * a stop are idempotent (`already-draining`, `already-stopped`). After the
 * claim is taken, the rule is read once more before its action: it must still
 * be pending, still carry this claim's time and the claim must not have
 * expired, so a worker that resumes after its TTL cannot act on a rule that was
 * cancelled or claimed by someone else. A cancel that lands after that check
 * comes too late. The caller runs one evaluation at a time, under the lease of
 * the conductor daemon.
 */

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { DEFAULT_STOP_WHEN_CLAIM_TTL_MS } from '../../domain/stop-when-records.js';
import { computeCallBudget } from '../../domain/daemon-tick.js';
import type { DaemonCallBudgetDecision } from '../../domain/daemon-tick.js';
import { spreadTurn } from '../../domain/merge-queue-settle.js';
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

export interface EvaluateStopWhenDependencies {
  readonly stopWhenRepo: Pick<StopWhenRepositoryPort, 'list' | 'claim' | 'releaseClaim' | 'markFired'>;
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
}

interface EvaluateStopWhenCounts {
  checked: number;
  fired: number;
  keptPending: number;
  actionFailures: number;
}

function emptyCounts(): EvaluateStopWhenCounts {
  return { checked: 0, fired: 0, keptPending: 0, actionFailures: 0 };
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
      if (!(await this.isStillPending(record.id))) {
        counts.keptPending += 1;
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

  private async isStillPending(id: string): Promise<boolean> {
    try {
      const records = await this.deps.stopWhenRepo.list();
      if (!Array.isArray(records)) {
        return false;
      }
      const current = records.find((record) => record.id === id);
      return current !== undefined && current.state === 'pending';
    } catch {
      return false;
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
    let claimed: StopWhenWriteResult;
    let claimedAtIso: string;
    try {
      claimedAtIso = this.deps.nowIso();
      claimed = await this.deps.stopWhenRepo.claim(record.id, claimedAtIso);
    } catch {
      counts.actionFailures += 1;
      return;
    }
    if (claimed.outcome === 'refused') {
      if (
        claimed.reason === 'already-claimed' ||
        claimed.reason === 'already-terminal' ||
        claimed.reason === 'not-found'
      ) {
        return;
      }
      counts.actionFailures += 1;
      return;
    }
    const claimToken = claimed.outcome === 'saved' ? claimed.claimToken : undefined;
    if (typeof claimToken !== 'string' || claimToken.length === 0) {
      counts.actionFailures += 1;
      return;
    }
    if (!(await this.claimStillHeld(record.id, claimedAtIso))) {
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
   * True only while the rule is still pending, still carries this worker's
   * claim time and the claim has not passed its TTL. A worker that paused past
   * the TTL can no longer tell whether the rule was cancelled or claimed by
   * another worker, so it must not dispatch.
   */
  private async claimStillHeld(id: string, claimedAtIso: string): Promise<boolean> {
    try {
      const records = await this.deps.stopWhenRepo.list();
      if (!Array.isArray(records)) {
        return false;
      }
      const current = records.find((record) => record.id === id);
      if (
        current === undefined ||
        current.state !== 'pending' ||
        current.claimedAtIso !== claimedAtIso
      ) {
        return false;
      }
      const nowMs = Date.parse(this.deps.nowIso());
      const claimedMs = Date.parse(claimedAtIso);
      if (!Number.isFinite(nowMs) || !Number.isFinite(claimedMs)) {
        return false;
      }
      return nowMs - claimedMs < DEFAULT_STOP_WHEN_CLAIM_TTL_MS;
    } catch {
      return false;
    }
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
        return (await this.deps.requestDriverDrain()) !== 'refused';
      }
      return (await this.deps.requestRunStop(record.target.runId)) !== 'refused';
    } catch {
      return false;
    }
  }

  private async markFired(id: string): Promise<boolean> {
    try {
      const result = await this.deps.stopWhenRepo.markFired(id, this.deps.nowIso());
      return result.outcome !== 'refused';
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

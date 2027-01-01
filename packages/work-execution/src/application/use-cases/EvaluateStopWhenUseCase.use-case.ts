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
 * A claim that is not given back stays with the rule until its window passes,
 * and no pass can act on the rule before that. The count `leftClaimed` names
 * the rules this pass leaves in that state, a rule another worker holds in the
 * meantime included.
 *
 * Right before the action the claim is renewed by its token. The store does
 * that in one atomic step and only while the rule is pending and this very
 * claim is current and unexpired, so a worker that paused cannot act on a rule
 * that was cancelled or taken over in the meantime, and the action starts with
 * a full claim window. One gap remains: a worker that pauses between the
 * renewal and the action for longer than that window can still act late.
 * Nothing here can close it, so both actions must be idempotent: their ports
 * answer `already-draining` and `already-stopped` for a repeated request.
 * The time limit is checked again right before the claim and right before the
 * action: a pass that ran out of time starts neither, releases a claim it
 * already holds and leaves the rule pending.
 * The caller runs one evaluation at a time, under the lease of the conductor
 * daemon.
 */

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { computeCallBudget } from '../../domain/daemon-tick.js';
import type { DaemonCallBudgetDecision } from '../../domain/daemon-tick.js';
import { spreadTurn } from '../../domain/merge-queue-settle.js';
import { readStopWhenRecord, type StopWhenRecord } from '../../domain/stop-when-records.js';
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
/** Refusals that mean the rule is finished or gone, so no claim is left behind. */
const NO_CLAIM_LEFT: ReadonlySet<string> = new Set(['already-terminal', 'not-found']);
/** Claim refusals that mean another worker holds the rule, or that it needs no action any more. */
const HANDLED_ELSEWHERE: ReadonlySet<string> = new Set(['already-claimed', ...NO_CLAIM_LEFT]);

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
  /**
   * The rules this pass leaves pending and claimed: the claim ended in neither
   * a saved fire nor a saved release, so no pass can act on the rule before
   * that claim's window passes.
   */
  readonly leftClaimed: number;
  readonly skippedNotPending: number;
  readonly rereadUnreadable: number;
}

interface EvaluateStopWhenCounts {
  checked: number;
  fired: number;
  keptPending: number;
  actionFailures: number;
  leftClaimed: number;
  skippedNotPending: number;
  rereadUnreadable: number;
}

type HoldClaimResult =
  | {
      readonly outcome: 'saved';
      readonly result: Extract<StopWhenWriteResult, { outcome: 'saved' }>;
    }
  | { readonly outcome: 'handled' }
  | { readonly outcome: 'failed' };

/** `accepted` for a saved or duplicate answer, `no-claim-left` for a refusal that leaves no claim, `failed` for the rest. */
type MarkFiredOutcome = 'accepted' | 'no-claim-left' | 'failed';

function emptyCounts(): EvaluateStopWhenCounts {
  return {
    checked: 0,
    fired: 0,
    keptPending: 0,
    actionFailures: 0,
    leftClaimed: 0,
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
      if (!(await this.fire(record, request.deadlineIso, counts))) {
        counts.keptPending += 1;
        return { outcome: 'budget-exhausted', reasonCode: null, ...counts };
      }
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
    if (!readStopWhenRecord(record).ok) {
      return false;
    }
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

  /**
   * False when the time limit passed before the action: nothing was asked for
   * and the claim is given back, or counted when it cannot be given back.
   */
  private async fire(
    record: StopWhenRecord,
    deadlineIso: string,
    counts: EvaluateStopWhenCounts,
  ): Promise<boolean> {
    if (!this.budget(deadlineIso).allowed) {
      return false;
    }
    const claimed = await this.holdClaim(
      () => this.deps.stopWhenRepo.claim(record.id, this.deps.nowIso()),
      counts,
    );
    if (claimed.outcome !== 'saved') {
      return true;
    }
    const claimToken = claimed.result.claimToken;
    if (typeof claimToken !== 'string' || claimToken.length === 0) {
      counts.actionFailures += 1;
      return true;
    }
    const renewed = await this.holdClaim(
      () => this.deps.stopWhenRepo.renewClaim(record.id, claimToken, this.deps.nowIso()),
      counts,
    );
    if (renewed.outcome !== 'saved') {
      if (renewed.outcome === 'failed') {
        await this.releaseClaim(record.id, claimToken, counts);
      }
      return true;
    }
    if (!this.budget(deadlineIso).allowed) {
      await this.releaseClaim(record.id, claimToken, counts);
      return false;
    }
    if (!(await this.dispatch(record))) {
      await this.releaseClaim(record.id, claimToken, counts);
      counts.actionFailures += 1;
      return true;
    }
    const marked = await this.markFired(record.id);
    if (marked !== 'accepted') {
      counts.actionFailures += 1;
      if (marked === 'failed') {
        counts.leftClaimed += 1;
      }
      return true;
    }
    counts.fired += 1;
    return true;
  }

  /**
   * The result of one claim write. A rule that another worker holds, or that
   * is finished or gone, is skipped; any other answer, or a throw, counts as
   * an action failure.
   */
  private async holdClaim(
    write: () => Promise<StopWhenWriteResult>,
    counts: EvaluateStopWhenCounts,
  ): Promise<HoldClaimResult> {
    try {
      const result = await write();
      if (result.outcome === 'saved') {
        return { outcome: 'saved', result };
      }
      if (result.outcome === 'refused' && HANDLED_ELSEWHERE.has(result.reason)) {
        return { outcome: 'handled' };
      }
    } catch {
      // Counted below: a claim that could not be written is not held.
    }
    counts.actionFailures += 1;
    return { outcome: 'failed' };
  }

  /**
   * A release failure never masks the refused action: the claim expires on its
   * own, and the rule is counted. Only a refusal that leaves no claim behind is
   * not counted; a rule another worker holds stays claimed and is counted.
   */
  private async releaseClaim(
    id: string,
    claimToken: string,
    counts: EvaluateStopWhenCounts,
  ): Promise<void> {
    try {
      const result = await this.deps.stopWhenRepo.releaseClaim(id, claimToken);
      if (result.outcome === 'saved') {
        return;
      }
      if (result.outcome === 'refused' && NO_CLAIM_LEFT.has(result.reason)) {
        return;
      }
      counts.leftClaimed += 1;
    } catch {
      counts.leftClaimed += 1;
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

  /**
   * Accepted by the named outcome of a plain answer alone; anything else is a
   * failure, and a refusal that leaves no claim behind is no failure of one.
   */
  private async markFired(id: string): Promise<MarkFiredOutcome> {
    try {
      const result: unknown = await this.deps.stopWhenRepo.markFired(id, this.deps.nowIso());
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        return 'failed';
      }
      const answer = result as { readonly outcome?: unknown; readonly reason?: unknown };
      const { outcome, reason } = answer;
      if (outcome === 'saved' || outcome === 'duplicate') {
        return 'accepted';
      }
      if (outcome === 'refused' && typeof reason === 'string' && NO_CLAIM_LEFT.has(reason)) {
        return 'no-claim-left';
      }
      return 'failed';
    } catch {
      return 'failed';
    }
  }
}

function refusedResult(
  reasonCode: 'store-unreadable' | 'invalid-request',
  counts: EvaluateStopWhenCounts,
): EvaluateStopWhenResult {
  return { outcome: 'refused', reasonCode, ...counts };
}

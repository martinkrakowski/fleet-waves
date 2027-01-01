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
 * the rules on which the claim of this pass is left, or may be left; a claim of
 * another worker is not counted. `NO_CLAIM_LEFT` alone decides it.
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

type StopWhenRefusal = Extract<StopWhenWriteResult, { outcome: 'refused' }>['reason'];

/**
 * The answer of one store write: `not-asked` when the clock failed before the
 * call, `unknown` for a throw or an answer that is none of the named ones.
 */
type WriteAnswer = 'saved' | 'duplicate' | StopWhenRefusal | 'not-asked' | 'unknown';

const REFUSALS: Readonly<Record<StopWhenRefusal, true>> = {
  'invalid-record': true,
  'id-conflict': true,
  'store-full': true,
  'read-only': true,
  'not-found': true,
  'already-terminal': true,
  'already-claimed': true,
};

/** Claim refusals that mean another worker holds the rule, or that it needs no action any more. */
const HANDLED_ELSEWHERE: ReadonlySet<WriteAnswer> = new Set<WriteAnswer>([
  'already-claimed',
  'already-terminal',
  'not-found',
]);

/** The store write that was the last word on the claim of this pass. */
type LastClaimWrite = 'claim' | 'renewal' | 'release' | 'mark-fired';

/**
 * For each last write, the answers after which no claim of this pass is left.
 * Every other answer leaves the claim, or may leave it, and is counted:
 * - `claim`: a refusal wrote nothing. A saved claim ends here only when its
 *   token cannot be used, so nothing can give it back.
 * - `renewal`: the rule is finished, gone, or not held by this pass any more.
 * - `release`: given back, finished, gone, or not held by this pass any more.
 * - `mark-fired`: the rule is finished or gone.
 */
const NO_CLAIM_LEFT: Readonly<Record<LastClaimWrite, ReadonlySet<WriteAnswer>>> = {
  claim: new Set<WriteAnswer>(['not-asked', ...(Object.keys(REFUSALS) as StopWhenRefusal[])]),
  renewal: HANDLED_ELSEWHERE,
  release: new Set<WriteAnswer>(['saved', ...HANDLED_ELSEWHERE]),
  'mark-fired': new Set<WriteAnswer>(['saved', 'duplicate', 'already-terminal', 'not-found']),
};

/** How the handling of one rule ended after its claim was asked for. */
interface ClaimedRuleEnd {
  readonly result: 'fired' | 'failed' | 'handled-elsewhere' | 'out-of-time';
  readonly lastWrite: LastClaimWrite;
  readonly answer: WriteAnswer;
}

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
   * The rules on which this pass leaves its own claim, or may leave it: no pass
   * can act on such a rule before that claim's window passes.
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

/** Only a plain answer with a named outcome, and a named reason for a refusal, is known. */
function readAnswer(result: unknown): WriteAnswer {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return 'unknown';
  }
  const { outcome, reason } = result as { readonly outcome?: unknown; readonly reason?: unknown };
  if (outcome === 'saved' || outcome === 'duplicate') {
    return outcome;
  }
  if (outcome === 'refused' && typeof reason === 'string' && Object.hasOwn(REFUSALS, reason)) {
    return reason as StopWhenRefusal;
  }
  return 'unknown';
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
   * and a claim already taken is given back. The one place that counts how the
   * handling of a rule ended.
   */
  private async fire(
    record: StopWhenRecord,
    deadlineIso: string,
    counts: EvaluateStopWhenCounts,
  ): Promise<boolean> {
    if (!this.budget(deadlineIso).allowed) {
      return false;
    }
    const end = await this.handleUnderClaim(record, deadlineIso);
    if (!NO_CLAIM_LEFT[end.lastWrite].has(end.answer)) {
      counts.leftClaimed += 1;
    }
    if (end.result === 'failed') {
      counts.actionFailures += 1;
    }
    if (end.result === 'fired') {
      counts.fired += 1;
    }
    return end.result !== 'out-of-time';
  }

  /** Every path from the claim on returns its end, so none can skip the counts. */
  private async handleUnderClaim(
    record: StopWhenRecord,
    deadlineIso: string,
  ): Promise<ClaimedRuleEnd> {
    const { stopWhenRepo } = this.deps;
    const claim = await this.writeAt((nowIso) => stopWhenRepo.claim(record.id, nowIso));
    const { claimToken } = claim;
    if (claim.answer !== 'saved' || typeof claimToken !== 'string' || claimToken.length === 0) {
      const result = HANDLED_ELSEWHERE.has(claim.answer) ? 'handled-elsewhere' : 'failed';
      return { result, lastWrite: 'claim', answer: claim.answer };
    }
    const { answer: renewal } = await this.writeAt((nowIso) =>
      stopWhenRepo.renewClaim(record.id, claimToken, nowIso),
    );
    if (HANDLED_ELSEWHERE.has(renewal)) {
      return { result: 'handled-elsewhere', lastWrite: 'renewal', answer: renewal };
    }
    if (renewal !== 'saved') {
      return this.endWithRelease(record.id, claimToken, 'failed');
    }
    if (!this.budget(deadlineIso).allowed) {
      return this.endWithRelease(record.id, claimToken, 'out-of-time');
    }
    if (!(await this.dispatch(record))) {
      return this.endWithRelease(record.id, claimToken, 'failed');
    }
    const { answer } = await this.writeAt((nowIso) => stopWhenRepo.markFired(record.id, nowIso));
    const accepted = answer === 'saved' || answer === 'duplicate';
    return { result: accepted ? 'fired' : 'failed', lastWrite: 'mark-fired', answer };
  }

  /** A release failure never masks why the rule was given back: the claim expires on its own. */
  private async endWithRelease(
    id: string,
    claimToken: string,
    result: 'failed' | 'out-of-time',
  ): Promise<ClaimedRuleEnd> {
    const { answer } = await this.write(() => this.deps.stopWhenRepo.releaseClaim(id, claimToken));
    return { result, lastWrite: 'release', answer };
  }

  /** One store write at the time of the clock; a clock that fails means the store was not asked. */
  private async writeAt(
    write: (nowIso: string) => Promise<StopWhenWriteResult>,
  ): Promise<{ readonly answer: WriteAnswer; readonly claimToken?: unknown }> {
    let nowIso: string;
    try {
      nowIso = this.deps.nowIso();
    } catch {
      return { answer: 'not-asked' };
    }
    return this.write(() => write(nowIso));
  }

  private async write(
    write: () => Promise<StopWhenWriteResult>,
  ): Promise<{ readonly answer: WriteAnswer; readonly claimToken?: unknown }> {
    try {
      const result = await write();
      const answer = readAnswer(result);
      return result?.outcome === 'saved' ? { answer, claimToken: result.claimToken } : { answer };
    } catch {
      return { answer: 'unknown' };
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
}

function refusedResult(
  reasonCode: 'store-unreadable' | 'invalid-request',
  counts: EvaluateStopWhenCounts,
): EvaluateStopWhenResult {
  return { outcome: 'refused', reasonCode, ...counts };
}

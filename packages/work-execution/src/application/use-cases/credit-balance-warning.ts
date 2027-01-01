/**
 * The optional low-balance warning of the conductor's credit floor. It judges the reading the floor has already
 * taken and found good, raises one notice while the balance is below the warning level, and closes it when the
 * balance is back at the level. It never halts, never reads the balance itself and never fails the pass.
 */

import { raceWithTimeout } from './reap-zombies/pass-budget.js';

export type CreditWarningNoticeKind = 'credit-warning-low' | 'credit-warning-config-invalid';

const LOW: CreditWarningNoticeKind = 'credit-warning-low';
const CONFIG_INVALID: CreditWarningNoticeKind = 'credit-warning-config-invalid';
const MAX_WARN_USD = 10_000;
/** No advisory notice call may hold a conductor pass longer than this. */
export const CREDIT_NOTICE_CALL_TIMEOUT_MS = 5_000;

/**
 * Race one advisory notice call against the fixed time limit; a late answer is ignored. The signal is aborted at
 * the limit: a call that only then learns what is stored must change nothing, because it may be something newer.
 */
export async function boundedNoticeCall<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  try {
    return await raceWithTimeout(call(limit.signal), CREDIT_NOTICE_CALL_TIMEOUT_MS, false);
  } finally {
    limit.abort();
  }
}

/** Bounded calls that raise or close a notice, and whether one of them may still land after its limit. */
export class NoticeWrites {
  private running = 0;

  get unsettled(): boolean {
    return this.running > 0;
  }

  async run<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return await boundedNoticeCall(async (signal) => {
      this.running += 1;
      try {
        return await call(signal);
      } finally {
        this.running -= 1;
      }
    });
  }
}

export const CREDIT_HALT_NOTICE_KINDS = ['credit-floor-halted', 'credit-floor-config-invalid'] as const;

/** A halt notice that may not have been raised yet; the stamp names the one halt it was made for. */
export interface CreditHaltNotice {
  readonly kind: (typeof CREDIT_HALT_NOTICE_KINDS)[number];
  readonly summary: string;
  readonly haltChangedAtIso: string;
}

/** What is stored for the halt in force; a stored notice that cannot be read is not "nothing pending". */
export type PendingCreditNotice =
  | { readonly status: 'none' }
  | { readonly status: 'pending'; readonly notice: CreditHaltNotice }
  | { readonly status: 'unreadable' };

export interface CreditWarningDependencies {
  /** The level in dollars; not a number when the configured value is not a plain amount. */
  readonly warnUsd: number;
  readonly hasOpenNotice: (projectId: string, kind: CreditWarningNoticeKind) => Promise<boolean>;
  /**
   * Closes the open notices of these kinds, each only as it was read: one raised since stays open, and nothing is
   * closed from a list read after the signal was aborted. Throws when one could not be closed.
   */
  readonly closeNotices: (
    projectId: string,
    kinds: readonly CreditWarningNoticeKind[],
    signal: AbortSignal,
  ) => Promise<void>;
}

/** What the warning uses of the credit floor. */
export interface CreditWarningFloor {
  readonly minUsd: number;
  readonly warning?: CreditWarningDependencies;
  readonly attentionProjectId?: () => Promise<string | null>;
  readonly recordAttentionItem?: (
    body: {
      readonly projectId: string;
      readonly kind: CreditWarningNoticeKind;
      readonly subject: { readonly kind: 'project'; readonly ref: string };
      readonly workOrderId: null;
      readonly summary: string;
    },
    actor: string,
  ) => Promise<unknown>;
}

export function isRefusal(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && 'outcome' in answer && answer.outcome === 'refused';
}

export class CreditBalanceWarning {
  /** What the stored notices already say; undefined after a start or a failure, so the next reading looks again. */
  private settled: CreditWarningNoticeKind | 'good' | undefined;
  private readonly writes = new NoticeWrites();

  /** Judge one good reading that is not below the floor. */
  async observe(floor: CreditWarningFloor, usd: number): Promise<void> {
    const { warning, attentionProjectId } = floor;
    if (warning === undefined || attentionProjectId === undefined) {
      return;
    }
    const { warnUsd } = warning;
    const valid = Number.isFinite(warnUsd) && warnUsd > floor.minUsd && warnUsd <= MAX_WARN_USD;
    const level = usd < warnUsd ? LOW : 'good';
    const next = valid ? level : CONFIG_INVALID;
    if (this.settled === next) {
      return;
    }
    this.settled = undefined;
    // Asked before anything is read: an earlier write may land at any time from here on.
    const unsettled = this.writes.unsettled;
    try {
      const projectId = await boundedNoticeCall(() => attentionProjectId());
      if (projectId === null) {
        return;
      }
      if (valid) {
        await this.writes.run((signal) =>
          warning.closeNotices(projectId, next === LOW ? [CONFIG_INVALID] : [CONFIG_INVALID, LOW], signal),
        );
      }
      if (next === 'good') {
        // An earlier raise that lands late would stay open, so the next good reading looks again.
        this.settled = unsettled ? undefined : next;
      } else if (await this.raise(floor, warning, projectId, next, usd, unsettled)) {
        this.settled = next;
      }
    } catch {
      // The notice is advisory; the next good reading tries again.
    }
  }

  /**
   * True when the notice is open, raised now or by an earlier process. While an earlier write is unsettled an open
   * notice is raised again: a late close is then bound to an older notice and leaves this one.
   */
  private async raise(
    floor: CreditWarningFloor,
    warning: CreditWarningDependencies,
    projectId: string,
    kind: CreditWarningNoticeKind,
    usd: number,
    unsettled: boolean,
  ): Promise<boolean> {
    if (!unsettled && await boundedNoticeCall(() => warning.hasOpenNotice(projectId, kind))) {
      return true;
    }
    const record = floor.recordAttentionItem;
    if (record === undefined) {
      return false;
    }
    const summary =
      kind === LOW
        ? `Provider credit balance $${usd.toFixed(2)} is below the warning level $${warning.warnUsd.toFixed(2)}; nothing is halted yet. Below the floor $${floor.minUsd.toFixed(2)} the conductor halts.`
        : 'Conductor credit warning level is invalid: it must be a plain dollar amount above the credit floor and at most 10000. Nothing is halted, and no low-balance warning is given. Correct it and restart the driver.';
    const answer = await this.writes.run(() =>
      record(
        { projectId, kind, subject: { kind: 'project', ref: projectId }, workOrderId: null, summary },
        'fleet-v2-conductor',
      ),
    );
    return !isRefusal(answer);
  }
}

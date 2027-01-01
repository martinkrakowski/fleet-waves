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

/** Race one advisory notice call against the fixed time limit; a late answer is ignored. */
export async function boundedNoticeCall<T>(call: () => Promise<T>): Promise<T> {
  return await raceWithTimeout(call(), CREDIT_NOTICE_CALL_TIMEOUT_MS, false);
}

export function isRefusal(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && 'outcome' in answer && answer.outcome === 'refused';
}

export interface CreditWarningDependencies {
  /** The level in dollars; not a number when the configured value is not a plain amount. */
  readonly warnUsd: number;
  readonly hasOpenNotice: (projectId: string, kind: CreditWarningNoticeKind) => Promise<boolean>;
  /** Closes the open notices of these kinds; throws when one could not be closed. */
  readonly closeNotices: (projectId: string, kinds: readonly CreditWarningNoticeKind[]) => Promise<void>;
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

export class CreditBalanceWarning {
  /** What the stored notices already say; undefined after a start or a failure, so the next reading looks again. */
  private settled: CreditWarningNoticeKind | 'good' | undefined;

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
    try {
      const projectId = await boundedNoticeCall(() => attentionProjectId());
      if (projectId === null) {
        return;
      }
      if (valid) {
        await boundedNoticeCall(() =>
          warning.closeNotices(projectId, next === LOW ? [CONFIG_INVALID] : [CONFIG_INVALID, LOW]),
        );
      }
      if (next !== 'good' && !(await this.raise(floor, warning, projectId, next, usd))) {
        return;
      }
      this.settled = next;
    } catch {
      // The notice is advisory; the next good reading tries again.
    }
  }

  /** True when the notice is open, raised now or by an earlier process. */
  private async raise(
    floor: CreditWarningFloor,
    warning: CreditWarningDependencies,
    projectId: string,
    kind: CreditWarningNoticeKind,
    usd: number,
  ): Promise<boolean> {
    if (await boundedNoticeCall(() => warning.hasOpenNotice(projectId, kind))) {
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
    const answer = await boundedNoticeCall(() =>
      record(
        { projectId, kind, subject: { kind: 'project', ref: projectId }, workOrderId: null, summary },
        'fleet-v2-conductor',
      ),
    );
    return !isRefusal(answer);
  }
}

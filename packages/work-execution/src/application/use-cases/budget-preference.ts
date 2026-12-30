/**
 * The daily request budget as a soft preference at a start: a seat over its
 * budget is passed over while another allowed seat exists, and used when none
 * does. An absent or unreadable catalogue, or an unreadable attempt store,
 * rests no seat: the hard bars are read elsewhere.
 */

import type { AttemptRecord } from '../../domain/execution-records.js';
import { budgetRestingSeats } from '../../domain/seat-daily-budget.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';

export const DEFAULT_BUDGET_ATTEMPT_LOOKUP_TIMEOUT_MS = 5_000;
export const MAX_BUDGET_ATTEMPT_LOOKUP_TIMEOUT_MS = 60_000;
const TIMED_OUT = Symbol('budget-attempt-lookup-timed-out');

export type BudgetRestingResolver = () => Promise<readonly string[]>;

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_BUDGET_ATTEMPT_LOOKUP_TIMEOUT_MS;
  }
  return Math.min(timeoutMs, MAX_BUDGET_ATTEMPT_LOOKUP_TIMEOUT_MS);
}

async function listAttemptsWithinDeadline(
  attempts: Pick<AttemptRepositoryPort, 'listAllAttempts'>,
  timeoutMs: number,
): Promise<readonly AttemptRecord[] | typeof TIMED_OUT> {
  const lookup = Promise.resolve().then(() => attempts.listAllAttempts());
  // A rejection arriving after the deadline has already fired must stay silent.
  lookup.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([lookup, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** The seats over their daily request budget at the configured clock, or none when the reads are unusable. */
export function budgetRestingResolver(deps: {
  readonly seatCatalog?: Pick<SeatCatalogPort, 'readSeatCatalog'>;
  readonly attempts: Pick<AttemptRepositoryPort, 'listAllAttempts'>;
  readonly nowIso: () => string;
  readonly timeoutMs?: number;
}): BudgetRestingResolver {
  const effectiveTimeoutMs = resolveTimeoutMs(deps.timeoutMs);
  return async () => {
    if (deps.seatCatalog === undefined) {
      return [];
    }
    try {
      const read = deps.seatCatalog.readSeatCatalog();
      if (read.outcome !== 'ok') {
        return [];
      }
      const outcome = await listAttemptsWithinDeadline(deps.attempts, effectiveTimeoutMs);
      if (outcome === TIMED_OUT) {
        return [];
      }
      return [
        ...budgetRestingSeats({
          seats: read.catalog.seats ?? [],
          attempts: outcome,
          nowIso: deps.nowIso(),
        }).keys(),
      ];
    } catch {
      return [];
    }
  };
}

/**
 * The hard bar plus resting seats when at least one candidate is outside their
 * union; the hard bar alone otherwise, so resting never empties the choices.
 */
export function withinBudget(
  barred: readonly string[],
  resting: readonly string[],
  candidates: readonly { readonly id: string }[],
): readonly string[] {
  const union = new Set([...barred, ...resting]);
  return candidates.some((candidate) => !union.has(candidate.id)) ? [...barred, ...resting] : barred;
}

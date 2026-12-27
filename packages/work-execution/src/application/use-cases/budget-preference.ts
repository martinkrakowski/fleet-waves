/**
 * The daily request budget as a soft preference at a start: a seat over its
 * budget is passed over while another allowed seat exists, and used when none
 * does. An absent or unreadable catalogue, or an unreadable attempt store,
 * rests no seat: the hard bars are read elsewhere.
 */

import { budgetRestingSeats } from '../../domain/seat-daily-budget.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';

export type BudgetRestingResolver = () => Promise<readonly string[]>;

/** The seats over their daily request budget at the configured clock, or none when the reads are unusable. */
export function budgetRestingResolver(deps: {
  readonly seatCatalog?: Pick<SeatCatalogPort, 'readSeatCatalog'>;
  readonly attempts: Pick<AttemptRepositoryPort, 'listAllAttempts'>;
  readonly nowIso: () => string;
}): BudgetRestingResolver {
  return async () => {
    if (deps.seatCatalog === undefined) {
      return [];
    }
    try {
      const read = deps.seatCatalog.readSeatCatalog();
      if (read.outcome !== 'ok') {
        return [];
      }
      const attempts = await deps.attempts.listAllAttempts();
      return [
        ...budgetRestingSeats({
          seats: read.catalog.seats ?? [],
          attempts,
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

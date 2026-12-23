/**
 * The daily request budget of a seat. Pure: the caller supplies the seats, the
 * stored attempts and the time.
 *
 * The budget is soft. It is compared before a new attempt starts, with what is
 * recorded then. A running attempt is never stopped, and starts at the same
 * moment do not see each other, so a day can end above the budget.
 */

import { parseIsoInstantMs } from '@fleet/shared';

import type { AttemptRecord } from './execution-records.js';
import type { SeatCatalogSeat, SeatUnavailability } from './seat-selection.js';

/** What an attempt counts while it has no measured step count. */
export const UNMEASURED_ATTEMPT_REQUESTS = 60;

/** The UTC date of a zoned ISO-8601 instant, or null for anything else. */
function utcDayOf(iso: unknown): string | null {
  const time = parseIsoInstantMs(iso);
  return time === null ? null : new Date(time).toISOString().slice(0, 10);
}

function requestsOf(attempt: AttemptRecord): number {
  const steps: unknown = attempt.usage?.steps;
  return typeof steps === 'number' && Number.isInteger(steps) && steps >= 0 ? steps : UNMEASURED_ATTEMPT_REQUESTS;
}

/** The requests of each seat's attempts on `today`; an unreadable date counts as today. */
function requestsBySeat(attempts: readonly AttemptRecord[], today: string): ReadonlyMap<string, number> {
  const totals = new Map<string, number>();
  for (const attempt of attempts) {
    const seatId = attempt.seatSelection?.seatId;
    if (typeof seatId === 'string' && (utcDayOf(attempt.createdAtIso) ?? today) === today) {
      totals.set(seatId, (totals.get(seatId) ?? 0) + requestsOf(attempt));
    }
  }
  return totals;
}

/**
 * The seats whose requests of the current UTC day have reached their budget,
 * each cooling until the next 00:00 UTC. A time that cannot be read rests no
 * seat.
 */
export function budgetRestingSeats(input: {
  readonly seats: readonly Pick<SeatCatalogSeat, 'id' | 'dailyRequestBudget'>[];
  readonly attempts: readonly AttemptRecord[];
  readonly nowIso: string;
}): ReadonlyMap<string, SeatUnavailability> {
  const resting = new Map<string, SeatUnavailability>();
  const today = utcDayOf(input.nowIso);
  if (today === null) {
    return resting;
  }
  const nextMidnight = new Date(input.nowIso);
  nextMidnight.setUTCHours(24, 0, 0, 0);
  const until = nextMidnight.toISOString();
  const totals = requestsBySeat(input.attempts, today);
  for (const seat of input.seats) {
    if (seat.dailyRequestBudget !== undefined && (totals.get(seat.id) ?? 0) >= seat.dailyRequestBudget) {
      resting.set(seat.id, { reason: 'cooling', until });
    }
  }
  return resting;
}

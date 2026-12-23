/**
 * The daily request budget of a seat. Pure: the caller supplies the seats, the
 * stored attempts and the time.
 *
 * The budget is soft. It is compared before a new attempt starts, with what is
 * recorded then. A running attempt is never stopped, and starts at the same
 * moment do not see each other, so a day can end above the budget.
 *
 * An attempt's day is read from `createdAtIso`, else from `updatedAtIso`. A date
 * is usable when it is a zoned ISO-8601 instant at most 24 hours ahead of the
 * clock; one on a later day counts as today. An attempt with no usable date is
 * not counted, so no record can rest a seat for more than two days.
 */

import { parseIsoInstantMs } from '@fleet/shared';

import type { AttemptRecord } from './execution-records.js';
import type { SeatCatalogSeat, SeatUnavailability } from './seat-selection.js';

/** What an attempt counts while it has no measured step count. */
export const UNMEASURED_ATTEMPT_REQUESTS = 60;

const MAX_AHEAD_MS = 24 * 60 * 60 * 1000;

function utcDayOf(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 10);
}

/** The attempt's instant, or null when neither date is usable at `nowMs`. */
function instantOf(attempt: AttemptRecord, nowMs: number): number | null {
  for (const iso of [attempt.createdAtIso, attempt.updatedAtIso]) {
    const time = parseIsoInstantMs(iso);
    if (time !== null && time <= nowMs + MAX_AHEAD_MS) {
      return time;
    }
  }
  return null;
}

function requestsOf(attempt: AttemptRecord): number {
  const steps: unknown = attempt.usage?.steps;
  return typeof steps === 'number' && Number.isInteger(steps) && steps >= 0 ? steps : UNMEASURED_ATTEMPT_REQUESTS;
}

/** The requests of each seat's attempts of the UTC day of `nowMs`, or of a usable later instant. */
function requestsBySeat(attempts: readonly AttemptRecord[], nowMs: number): ReadonlyMap<string, number> {
  const today = utcDayOf(nowMs);
  const totals = new Map<string, number>();
  for (const attempt of attempts) {
    const seatId = attempt.seatSelection?.seatId;
    const time = instantOf(attempt, nowMs);
    if (typeof seatId === 'string' && time !== null && utcDayOf(time) >= today) {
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
  const nowMs = parseIsoInstantMs(input.nowIso);
  if (nowMs === null) {
    return resting;
  }
  const nextMidnight = new Date(nowMs);
  nextMidnight.setUTCHours(24, 0, 0, 0);
  const until = nextMidnight.toISOString();
  const totals = requestsBySeat(input.attempts, nowMs);
  for (const seat of input.seats) {
    if (seat.dailyRequestBudget !== undefined && (totals.get(seat.id) ?? 0) >= seat.dailyRequestBudget) {
      resting.set(seat.id, { reason: 'cooling', until });
    }
  }
  return resting;
}

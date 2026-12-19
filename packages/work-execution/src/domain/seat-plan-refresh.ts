/**
 * Seat-plan refresh (pure): the remaining seats of a run's plan, rebuilt from the plan the
 * installation builds now. The first-pass list is never touched, the fix list only gains seats
 * at its end and only the review list is rebuilt, so the indexes of attempts already made stay
 * valid. Total: every refusal is a typed value and nothing here throws. The digest of a plan is
 * the caller's (the domain imports no hashing). No clock, no I/O, no environment.
 */

import { readBoundedDenseArray, snapshotPlainDataRecord } from './plain-record-reads.js';
import type { SameModelFamily } from './seat-selection.js';
import { seatPlanFamilyConflicts } from './seat-selection.js';
import { SeatPlan, type SeatPlanProps, type SeatPlanSeat } from './value-objects/SeatPlan.vo.js';

export const SEAT_PLAN_REFRESH_MAX_MODELS = 64;
export const SEAT_PLAN_REFRESH_MAX_BARRED = 256;
export const SEAT_PLAN_REFRESH_MAX_LOCKED = 64;
const MAX_SEATS_PER_ROLE = 64;
const MAX_TRIGGERS = 32;

export type SeatPlanRefreshRefusal =
  | 'malformed-input'
  | 'current-plan-invalid'
  | 'catalog-plan-invalid'
  | 'no-eligible-reviewer'
  | 'locked-review-index-moved'
  | 'family-conflict';

export type SeatPlanRefreshResult =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly plan: SeatPlanProps;
      /** Ids of the fix seats appended. */
      readonly added: readonly string[];
      /** Ids of catalogue fix seats skipped because they share a model family with a reviewer. */
      readonly dropped: readonly string[];
    }
  | { readonly ok: false; readonly reason: SeatPlanRefreshRefusal };

interface ParsedInput {
  readonly current: SeatPlan | null;
  readonly catalog: SeatPlan | null;
  readonly implementerModels: readonly string[];
  readonly barred: ReadonlySet<string>;
  readonly locked: readonly number[];
  readonly sameFamily: SameModelFamily;
}

function stringList(value: unknown, cap: number): string[] | null {
  const read = readBoundedDenseArray(value, cap);
  if (read === null || !read.array.every((item) => typeof item === 'string')) {
    return null;
  }
  return [...(read.array as string[])];
}

function indexList(value: unknown, cap: number): number[] | null {
  const read = readBoundedDenseArray(value, cap);
  if (read === null || !read.array.every((item) => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)) {
    return null;
  }
  return [...(read.array as number[])];
}

function cleanSeat(raw: unknown): Record<string, unknown> | null {
  const seat = snapshotPlainDataRecord(raw);
  if (seat === null) {
    return null;
  }
  if (seat['on'] !== undefined) {
    const triggers = readBoundedDenseArray(seat['on'], MAX_TRIGGERS);
    if (triggers === null) {
      return null;
    }
    seat['on'] = [...triggers.array];
  }
  return { ...seat };
}

function cleanRole(raw: unknown): unknown[] | null {
  const read = readBoundedDenseArray(raw, MAX_SEATS_PER_ROLE);
  if (read === null) {
    return null;
  }
  const seats: unknown[] = [];
  for (const item of read.array) {
    const seat = cleanSeat(item);
    if (seat === null) {
      return null;
    }
    seats.push(seat);
  }
  return seats;
}

/** A plan copied through descriptor-safe reads, then parsed by `SeatPlan`; null when either step refuses. */
function cleanPlan(raw: unknown): SeatPlan | null {
  const record = snapshotPlainDataRecord(raw);
  if (record === null) {
    return null;
  }
  const copy: Record<string, unknown> = { ...record };
  for (const role of ['first-pass', 'fix', 'review'] as const) {
    if (record[role] === undefined) {
      continue;
    }
    const seats = cleanRole(record[role]);
    if (seats === null) {
      return null;
    }
    copy[role] = seats;
  }
  const created = SeatPlan.create(copy);
  return created.success && created.value !== undefined ? created.value : null;
}

function parseInput(input: unknown): ParsedInput | null {
  const record = snapshotPlainDataRecord(input);
  if (record === null || typeof record['sameFamily'] !== 'function') {
    return null;
  }
  const implementerModels = stringList(record['implementerModels'], SEAT_PLAN_REFRESH_MAX_MODELS);
  const barred = stringList(record['barredSeatIds'], SEAT_PLAN_REFRESH_MAX_BARRED);
  const locked = indexList(record['lockedReviewSeatIndexes'], SEAT_PLAN_REFRESH_MAX_LOCKED);
  if (implementerModels === null || barred === null || locked === null) {
    return null;
  }
  return {
    // A plan that does not parse is a named refusal later, not a malformed input.
    current: cleanPlan(record['current']),
    catalog: cleanPlan(record['catalogPlan']),
    implementerModels,
    barred: new Set(barred),
    locked,
    sameFamily: record['sameFamily'] as SameModelFamily,
  };
}

interface FamilyGuard {
  readonly same: SameModelFamily;
  broken(): boolean;
}

/** The caller's comparator, wrapped so a throw or a non-boolean answer is remembered and read as "not the same". */
function guardedFamily(sameFamily: SameModelFamily): FamilyGuard {
  let failed = false;
  return {
    same: (left, right) => {
      try {
        const answer: unknown = sameFamily(left, right);
        if (typeof answer !== 'boolean') {
          failed = true;
          return false;
        }
        return answer;
      } catch {
        failed = true;
        return false;
      }
    },
    broken: () => failed,
  };
}

function sharesFamily(model: string, others: readonly string[], same: SameModelFamily): boolean {
  return others.some((other) => same(model, other));
}

function reviewersOf(parsed: ParsedInput, same: SameModelFamily): SeatPlanSeat[] {
  const implementers = [
    ...parsed.implementerModels,
    ...parsed.current!.getSeats('first-pass').map((seat) => seat.model),
    ...parsed.current!.getSeats('fix').map((seat) => seat.model),
  ];
  return parsed.catalog!
    .getSeats('review')
    .filter((seat) => !parsed.barred.has(seat.id) && !sharesFamily(seat.model, implementers, same));
}

function appendedFixSeats(
  parsed: ParsedInput,
  review: readonly SeatPlanSeat[],
  same: SameModelFamily,
): { readonly added: SeatPlanSeat[]; readonly dropped: string[] } {
  const known = new Set(parsed.current!.getSeats('fix').map((seat) => seat.id));
  const reviewerModels = review.map((seat) => seat.model);
  const added: SeatPlanSeat[] = [];
  const dropped: string[] = [];
  for (const seat of parsed.catalog!.getSeats('fix')) {
    if (known.has(seat.id) || parsed.barred.has(seat.id)) {
      continue;
    }
    if (sharesFamily(seat.model, reviewerModels, same)) {
      dropped.push(seat.id);
    } else {
      added.push(seat);
    }
  }
  return { added, dropped };
}

function lockedIndexMoved(current: SeatPlan, review: readonly SeatPlanSeat[], locked: readonly number[]): boolean {
  const before = current.getSeats('review');
  return locked.some((index) => before[index]?.id !== review[index]?.id || before[index]?.model !== review[index]?.model);
}

/**
 * Plan the refresh of a run's remaining seats. Input (plain data, read once): `current`,
 * `catalogPlan`, `implementerModels` (every attempt's model), `barredSeatIds`,
 * `lockedReviewSeatIndexes` and the `sameFamily` comparator. Cost: O(own keys) per copied record
 * plus O(seats times models), every list capped.
 */
export function planSeatPlanRefresh(input: unknown): SeatPlanRefreshResult {
  try {
    return planRefresh(input);
  } catch {
    // A revoked Proxy or a throwing trap anywhere in the input is a refusal, never an exception.
    return { ok: false, reason: 'malformed-input' };
  }
}

function planRefresh(input: unknown): SeatPlanRefreshResult {
  const parsed = parseInput(input);
  if (parsed === null) {
    return { ok: false, reason: 'malformed-input' };
  }
  if (parsed.current === null) {
    return { ok: false, reason: 'current-plan-invalid' };
  }
  if (parsed.catalog === null) {
    return { ok: false, reason: 'catalog-plan-invalid' };
  }
  const guard = guardedFamily(parsed.sameFamily);
  const review = reviewersOf(parsed, guard.same);
  if (review.length === 0) {
    return { ok: false, reason: guard.broken() ? 'malformed-input' : 'no-eligible-reviewer' };
  }
  if (lockedIndexMoved(parsed.current, review, parsed.locked)) {
    return { ok: false, reason: 'locked-review-index-moved' };
  }
  const { added, dropped } = appendedFixSeats(parsed, review, guard.same);
  const created = SeatPlan.create({
    version: 1,
    'first-pass': parsed.current.getSeats('first-pass'),
    fix: [...parsed.current.getSeats('fix'), ...added],
    review,
  });
  if (!created.success || created.value === undefined) {
    return { ok: false, reason: 'catalog-plan-invalid' };
  }
  const plan = created.value;
  const conflicts = seatPlanFamilyConflicts(plan, guard.same);
  if (guard.broken()) {
    return { ok: false, reason: 'malformed-input' };
  }
  if (conflicts.length > 0) {
    return { ok: false, reason: 'family-conflict' };
  }
  return {
    ok: true,
    changed: JSON.stringify(plan.toJSON()) !== JSON.stringify(parsed.current.toJSON()),
    plan: plan.toJSON(),
    added: added.map((seat) => seat.id),
    dropped,
  };
}

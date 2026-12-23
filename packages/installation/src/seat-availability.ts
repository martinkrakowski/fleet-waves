import { parseIsoInstantMs } from '@fleet/shared';

import type { SeatState } from './types.js';

export const SEAT_PRIORITY_BOUNDS = Object.freeze({ min: 0, max: 1000 });
export const SEAT_WEIGHT_BOUNDS = Object.freeze({ min: 1, max: 100 });
export const SEAT_DAILY_REQUEST_BUDGET_BOUNDS = Object.freeze({ min: 1, max: 1_000_000 });

const REASON = /^[A-Za-z0-9 ._:/-]{1,120}$/;

/** The availability fields read from one seat or chain step; absent fields stay absent. */
export interface SeatAvailabilityFields {
  state?: SeatState;
  priority?: number;
  weight?: number;
  reason?: string;
  until?: string;
}

function readInteger(
  entry: Readonly<Record<string, unknown>>,
  key: 'priority' | 'weight',
  bounds: { readonly min: number; readonly max: number },
  path: string,
  errors: string[],
): number | undefined {
  if (!Object.hasOwn(entry, key)) {
    return undefined;
  }
  const value = entry[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    errors.push(`${path}.${key}: must be an integer from ${bounds.min} to ${bounds.max}`);
    return undefined;
  }
  return value;
}

/**
 * Reads `state`, `reason` and `until` (and, for a chain step, `priority` and `weight`). Errors name a path and
 * a rule, never a value.
 */
export function readSeatAvailability(
  entry: Readonly<Record<string, unknown>>,
  path: string,
  errors: string[],
  step: boolean,
): SeatAvailabilityFields {
  const states: readonly SeatState[] = step ? ['active', 'inactive', 'trial'] : ['active', 'inactive'];
  const out: SeatAvailabilityFields = {};
  if (Object.hasOwn(entry, 'state')) {
    const state = states.find((candidate) => candidate === entry['state']);
    if (state === undefined) {
      errors.push(`${path}.state: must be one of ${states.join(', ')}`);
    } else {
      out.state = state;
    }
  }
  if (step) {
    const priority = readInteger(entry, 'priority', SEAT_PRIORITY_BOUNDS, path, errors);
    const weight = readInteger(entry, 'weight', SEAT_WEIGHT_BOUNDS, path, errors);
    Object.assign(out, priority === undefined ? {} : { priority }, weight === undefined ? {} : { weight });
  }
  for (const key of ['reason', 'until'] as const) {
    if (!Object.hasOwn(entry, key)) {
      continue;
    }
    const value = entry[key];
    const valid =
      typeof value === 'string' &&
      (key === 'reason' ? REASON.test(value) : parseIsoInstantMs(value) !== null);
    if (out.state !== 'inactive') {
      errors.push(`${path}.${key}: only allowed with state inactive`);
    } else if (!valid) {
      errors.push(`${path}.${key}: must be ${key === 'reason' ? 'a short plain text' : 'an ISO date and time with a zone'}`);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** True when the record is inactive at `nowMs`: state `inactive` with no `until`, or an `until` still ahead; an unreadable instant stays inactive. */
export function isInactiveAt(state: unknown, until: unknown, nowMs: number): boolean {
  if (state !== 'inactive') {
    return false;
  }
  const end = parseIsoInstantMs(until);
  return end === null || !Number.isFinite(nowMs) || nowMs < end;
}

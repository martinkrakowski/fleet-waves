/**
 * Seat availability in a chain: which steps are offered, and in what order. Pure: the caller supplies the
 * instant and the seed. A chain with no availability field anywhere comes back exactly as written.
 */

import { parseIsoInstantMs } from '@fleet/shared';

/** The availability fields of one chain step or seat, as a structural subset. */
export interface SeatAvailabilityFacts {
  readonly state?: string;
  readonly priority?: number;
  readonly weight?: number;
  readonly until?: string;
  /** Why it is inactive: for an operator to read, never for selection. */
  readonly reason?: string;
}

export const DEFAULT_TRIAL_PERCENT = 10;

/** True when the record is inactive at `nowIso`: no `until`, or one still ahead; an unreadable instant stays inactive. */
export function isSeatInactive(facts: SeatAvailabilityFacts | undefined, nowIso: string): boolean {
  if (facts?.state !== 'inactive') {
    return false;
  }
  const end = parseIsoInstantMs(facts.until);
  const now = parseIsoInstantMs(nowIso);
  return end === null || now === null || now < end;
}

/** FNV-1a with a final mix: a stable 32-bit draw from a text, so a given run always draws the same. */
function draw(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

/** A step's share: 1 when unset, and nothing for a value that is not a positive number. */
function shareOf(step: SeatAvailabilityFacts): number {
  const weight = step.weight ?? 1;
  return Number.isFinite(weight) && weight > 0 ? weight : 0;
}

/** A 53-bit uniform draw in `[0, 1)` built from two independent 32-bit hashes. */
function drawUnit(seed: string): number {
  const high = draw(`${seed}\u0000hi`) >>> 5;
  const low = draw(`${seed}\u0000lo`) >>> 6;
  return (high * 67_108_864 + low) / 9_007_199_254_740_992;
}

/** Orders one priority group: seats are drawn one at a time, in proportion to weight. */
function drawnByWeight<S extends { readonly seatId: string } & SeatAvailabilityFacts>(group: S[], seed: string): S[] {
  const left = [...group];
  const out: S[] = [];
  while (left.length > 1) {
    const shares = left.map(shareOf);
    const maxWeight = Math.max(...shares);
    if (maxWeight <= 0) {
      break;
    }
    const normalized = shares.map((share) => share / maxWeight);
    const total = normalized.reduce((sum, share) => sum + share, 0);
    let ticket = drawUnit(`${seed}\u0000${out.length}`) * total;
    const found = normalized.findIndex((share) => (ticket -= share) < 0);
    const index = found < 0 ? left.length - 1 : found;
    out.push(...left.splice(index, 1));
  }
  return [...out, ...left];
}

/**
 * The steps of one chain that a run is offered, best first. `inactive` steps (or steps of an inactive seat)
 * are left out. Priority is ascending, defaulting to the step's position; equal priorities are shared by
 * weight, drawn from `seed` (no seed: chain order). A `trial` step is left out unless the seed draws it (its
 * weight is the percent, default 10), and then it leads, so it is never the last resort. A chain with trial
 * steps only offers nothing.
 */
export function offeredSteps<S extends { readonly seatId: string } & SeatAvailabilityFacts>(input: {
  readonly steps: readonly S[];
  readonly seatOf: (seatId: string) => SeatAvailabilityFacts | undefined;
  readonly nowIso: string;
  readonly seed: string | null;
  readonly role: string;
}): S[] {
  const live = input.steps
    .map((step, position) => ({ step, position }))
    .filter(({ step }) => !isSeatInactive(step, input.nowIso) && !isSeatInactive(input.seatOf(step.seatId), input.nowIso));
  const steady = live.filter(({ step }) => step.state !== 'trial');
  const groups = new Map<number, S[]>();
  for (const { step, position } of steady) {
    const priority = step.priority ?? position;
    groups.set(priority, [...(groups.get(priority) ?? []), step]);
  }
  const ordered = [...groups.keys()]
    .sort((left, right) => left - right)
    .flatMap((priority) => {
      const group = groups.get(priority)!;
      return input.seed === null ? group : drawnByWeight(group, `${input.seed}\u0000${input.role}\u0000${priority}`);
    });
  if (ordered.length === 0 || input.seed === null) {
    return ordered;
  }
  const trial = live.find(
    ({ step }) =>
      step.state === 'trial' &&
      draw(`${input.seed}\u0000${input.role}\u0000trial\u0000${step.seatId}`) % 100 < (step.weight ?? DEFAULT_TRIAL_PERCENT),
  );
  return trial === undefined ? ordered : [trial.step, ...ordered];
}

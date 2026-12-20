/**
 * The seats a conducted run may not be given now: the project's free-seat bar, the seats the installation
 * has turned off for the role and, when the installation asks for it, the seats resting after a refusal or a
 * limit. Resting is read from attempt records; nothing here writes, and no configuration file is changed.
 */

import { coolingSeatIds } from '../../domain/seat-selection.js';
import { isSeatInactive } from '../../domain/seat-availability.js';
import { MODEL_REFUSAL_CLASSES } from '../../domain/value-objects/StopReason.vo.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import { SeatBarUnreadableError, type FreeSeatBarResolver, type SeatBarRole } from './free-seat-eligibility.js';

export interface TurnedOffSeats {
  readonly chain: readonly string[];
  readonly off: readonly string[];
  /** The reasons written for the turned-off seats, when there are any. */
  readonly reasons?: readonly string[];
  /** The catalogue is there but cannot be read, so which seats are off is not known: nothing may be given. */
  readonly unreadable?: true;
}

/**
 * The role's chain as the catalogue declares it (no fix chain: the implementer chain) and its turned-off
 * seats. An installation with no catalogue turns nothing off.
 */
export function turnedOffSeatsOf(
  seatCatalog: Pick<SeatCatalogPort, 'readSeatCatalog'>,
  role: SeatBarRole,
  nowIso: string,
): TurnedOffSeats {
  try {
    const read = seatCatalog.readSeatCatalog();
    if (read.outcome !== 'ok') {
      return read.outcome === 'absent' ? { chain: [], off: [] } : { chain: [], off: [], unreadable: true };
    }
    const chains = read.catalog.chains;
    const declared = role === 'fix' && (chains?.fix?.length ?? 0) === 0 ? chains?.implementer : chains?.[role];
    const steps = declared ?? [];
    const seats = new Map((read.catalog.seats ?? []).map((seat) => [seat.id, seat] as const));
    const off: string[] = [];
    const reasons: string[] = [];
    for (const step of steps) {
      const by = [step, seats.get(step.seatId)].find((facts) => isSeatInactive(facts, nowIso));
      if (by !== undefined) {
        off.push(step.seatId);
        reasons.push(...(by.reason === undefined ? [] : [by.reason]));
      }
    }
    return { chain: steps.map((step) => step.seatId), off, ...(reasons.length > 0 ? { reasons } : {}) };
  } catch {
    return { chain: [], off: [], unreadable: true };
  }
}

export function seatBarResolver(deps: {
  readonly freeSeatBar: FreeSeatBarResolver;
  readonly seatCatalog: Pick<SeatCatalogPort, 'readSeatCatalog'>;
  readonly attempts: Pick<AttemptRepositoryPort, 'listAllAttempts'>;
  /** Minutes a refused seat rests; 0 or absent: no resting. */
  readonly restMinutes?: number;
  readonly nowIso: () => string;
}): FreeSeatBarResolver {
  return async (workOrderId, role) => {
    // Free seats have never been barred from review.
    const free = role === 'reviewer' ? [] : await deps.freeSeatBar(workOrderId);
    if (role === undefined) {
      return free;
    }
    const nowIso = deps.nowIso();
    const { chain, off, unreadable } = turnedOffSeatsOf(deps.seatCatalog, role, nowIso);
    if (unreadable) {
      // A frozen plan may name a seat that was turned off: with no way to tell, no seat is given.
      throw new SeatBarUnreadableError();
    }
    const barred = [...new Set([...free, ...off])];
    if ((deps.restMinutes ?? 0) <= 0) {
      return barred;
    }
    let resting: string[];
    try {
      resting = [
        ...coolingSeatIds({
          attempts: await deps.attempts.listAllAttempts(),
          observations: [],
          nowIso,
          cooldownMinutes: deps.restMinutes!,
          observationCooldownMinutes: 0,
          classes: [...MODEL_REFUSAL_CLASSES, 'runner-refused', 'runner-unavailable'],
        }).keys(),
      ];
    } catch {
      // A seat refused a moment ago could be given again: with resting asked for, give none.
      throw new SeatBarUnreadableError();
    }
    // Resting never empties a role: with no other seat left, the resting one is tried again.
    return chain.every((id) => barred.includes(id) || resting.includes(id)) ? barred : [...new Set([...barred, ...resting])];
  };
}

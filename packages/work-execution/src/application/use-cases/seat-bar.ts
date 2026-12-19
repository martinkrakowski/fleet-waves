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
import type { FreeSeatBarResolver, SeatBarRole } from './free-seat-eligibility.js';

/** The role's chain as the catalogue declares it (no fix chain: the implementer chain) and its turned-off seats. */
export function turnedOffSeatsOf(
  seatCatalog: Pick<SeatCatalogPort, 'readSeatCatalog'>,
  role: SeatBarRole,
  nowIso: string,
): { readonly chain: readonly string[]; readonly off: readonly string[] } {
  try {
    const read = seatCatalog.readSeatCatalog();
    if (read.outcome !== 'ok') {
      return { chain: [], off: [] };
    }
    const chains = read.catalog.chains;
    const declared = role === 'fix' && (chains?.fix?.length ?? 0) === 0 ? chains?.implementer : chains?.[role];
    const steps = declared ?? [];
    const seats = new Map((read.catalog.seats ?? []).map((seat) => [seat.id, seat] as const));
    const off = steps
      .filter((step) => isSeatInactive(step, nowIso) || isSeatInactive(seats.get(step.seatId), nowIso))
      .map((step) => step.seatId);
    return { chain: steps.map((step) => step.seatId), off };
  } catch {
    return { chain: [], off: [] };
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
    const { chain, off } = turnedOffSeatsOf(deps.seatCatalog, role, nowIso);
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
      return barred;
    }
    // Resting never empties a role: with no other seat left, the resting one is tried again.
    return chain.every((id) => barred.includes(id) || resting.includes(id)) ? barred : [...new Set([...barred, ...resting])];
  };
}

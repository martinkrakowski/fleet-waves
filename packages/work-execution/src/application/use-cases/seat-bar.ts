/**
 * The seats a conducted run may not be given now: the project's free-seat bar, the seats the installation
 * has turned off for the role and, when the installation asks for it, the seats resting after a refusal or a
 * limit, and the seats whose key is marked on every lane host. Resting is read from attempt records; nothing
 * here writes, and no configuration file is changed.
 */

import { parseSeatTool } from '../../domain/execution-records.js';
import { seatIdsMarkedOnEveryHost } from '../../domain/seat-health.js';
import { coolingSeatIds } from '../../domain/seat-selection.js';
import { isSeatInactive } from '../../domain/seat-availability.js';
import { MODEL_REFUSAL_CLASSES } from '../../domain/value-objects/StopReason.vo.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import type { SeatHealthStorePort } from '../ports/out/SeatHealthStorePort.out-port.js';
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

/** Where the marks of refused seat keys are read, and the hosts a lane may run on. */
export interface SeatBarHealth {
  /** Off: the marks are not even read. */
  readonly enabled: boolean;
  readonly load: SeatHealthStorePort['load'];
  /** The bar is asked before a host is chosen, so a seat is barred only when marked on all of these. */
  readonly hosts: readonly string[];
}

/**
 * The seats of the chain whose key is marked on every host. Marks only advise: when they cannot be read, or
 * there is no host to judge by, no seat is named.
 */
async function markedSeatIdsOf(
  health: SeatBarHealth | undefined,
  seatCatalog: Pick<SeatCatalogPort, 'readSeatCatalog'>,
  chain: readonly string[],
): Promise<string[]> {
  if (health?.enabled !== true || health.hosts.length === 0) {
    return [];
  }
  try {
    const loaded = await health.load();
    const read = seatCatalog.readSeatCatalog();
    if (loaded.outcome !== 'ok' || read.outcome !== 'ok') {
      return [];
    }
    const seats = (read.catalog.seats ?? []).flatMap(({ id, model, tool }) => {
      const runner = parseSeatTool(tool);
      return runner !== undefined && chain.includes(id) ? [{ id, model, tool: runner }] : [];
    });
    return seatIdsMarkedOnEveryHost(seats, health.hosts, new Set(loaded.state.marks.map((mark) => mark.key)));
  } catch {
    return [];
  }
}

/** The seats resting after a refusal; throws when the attempts cannot be read. */
async function restingSeatIdsOf(
  attempts: Pick<AttemptRepositoryPort, 'listAllAttempts'>,
  restMinutes: number,
  nowIso: string,
): Promise<string[]> {
  if (restMinutes <= 0) {
    return [];
  }
  try {
    return [
      ...coolingSeatIds({
        attempts: await attempts.listAllAttempts(),
        observations: [],
        nowIso,
        cooldownMinutes: restMinutes,
        observationCooldownMinutes: 0,
        classes: [...MODEL_REFUSAL_CLASSES, 'runner-refused', 'runner-unavailable'],
      }).keys(),
    ];
  } catch {
    // A seat refused a moment ago could be given again: with resting asked for, give none.
    throw new SeatBarUnreadableError();
  }
}

export function seatBarResolver(deps: {
  readonly freeSeatBar: FreeSeatBarResolver;
  readonly seatCatalog: Pick<SeatCatalogPort, 'readSeatCatalog'>;
  readonly attempts: Pick<AttemptRepositoryPort, 'listAllAttempts'>;
  /** Minutes a refused seat rests; 0 or absent: no resting. */
  readonly restMinutes?: number;
  /** Absent: no seat is skipped for a marked key. */
  readonly health?: SeatBarHealth;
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
    const resting = await restingSeatIdsOf(deps.attempts, deps.restMinutes ?? 0, nowIso);
    const leavesNone = (held: readonly string[]) => chain.every((id) => barred.includes(id) || held.includes(id));
    // Resting never empties a role: with no other seat left, the resting one is tried again.
    const given = leavesNone(resting) ? barred : [...new Set([...barred, ...resting])];
    // Review seats are not judged by their key.
    const marked = role === 'reviewer' ? [] : await markedSeatIdsOf(deps.health, deps.seatCatalog, chain);
    // Marks never empty a role either. This looks at the catalogue's chain, not at a run's frozen plan.
    return leavesNone([...resting, ...marked]) ? given : [...new Set([...given, ...marked])];
  };
}

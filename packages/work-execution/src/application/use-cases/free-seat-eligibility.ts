/**
 * Free-seat eligibility of one project (CB17). Seats with `costClass: "free"` see public
 * repositories only, so a project whose profile does not say `allowFreeSeats: true` may never run a
 * lane on one. The profile field is explicit per project: absent, false, an unreadable profile, an
 * unknown project and an unwired profile read all bar the free seats (fail closed).
 */

import { freeSeatIdsFromCatalog } from '../../domain/seat-selection.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';

export type FreeSeatBar =
  | { readonly ok: true; readonly ineligibleSeatIds: readonly string[] }
  | { readonly ok: false };

/**
 * The seat ids a project may not use. `freeSeatIds` are the catalogue's free seats; with none there is
 * nothing to bar and the profile is not read. `ok: false` means the profile read threw, which a caller
 * refuses with a fixed code and never guesses past.
 */
export async function freeSeatsBarredFor(input: {
  readonly profileRead: Pick<ProjectProfileReadPort, 'readProjectProfile'> | undefined;
  readonly projectId: string;
  readonly freeSeatIds: readonly string[];
}): Promise<FreeSeatBar> {
  if (input.freeSeatIds.length === 0) {
    return { ok: true, ineligibleSeatIds: [] };
  }
  if (input.profileRead === undefined) {
    return { ok: true, ineligibleSeatIds: input.freeSeatIds };
  }
  let profile;
  try {
    profile = await input.profileRead.readProjectProfile(input.projectId);
  } catch {
    return { ok: false };
  }
  return { ok: true, ineligibleSeatIds: profile?.allowFreeSeats === true ? [] : input.freeSeatIds };
}

/** Resolves the free seat ids a work order's project may not use (CB17); never throws. */
/** Which seats may be given is not known (an unreadable catalogue or attempt store): the caller gives none. */
export class SeatBarUnreadableError extends Error {
  constructor() {
    super('seat-bar-unreadable');
  }
}

export type SeatBarRole = 'implementer' | 'fix' | 'reviewer';

/** The seats a run may not be given; with a `role`, also those the composed bar holds back for that role. */
export type FreeSeatBarResolver = (workOrderId: string, role?: SeatBarRole) => Promise<readonly string[]>;

/**
 * The resolver the conductor's advance path uses: work order, then its project's profile, then the
 * catalogue's free seats. Any read that fails or finds nothing bars every free seat (fail closed); a
 * catalogue that cannot be read declares no free seat, so there is nothing to bar.
 */
export function freeSeatBarResolver(deps: {
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  readonly profileRead?: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
  readonly seatCatalog: Pick<SeatCatalogPort, 'readSeatCatalog'>;
}): FreeSeatBarResolver {
  return async (workOrderId) => {
    let freeSeatIds: readonly string[];
    try {
      const read = deps.seatCatalog.readSeatCatalog();
      freeSeatIds = read.outcome === 'ok' ? freeSeatIdsFromCatalog(read.catalog) : [];
    } catch {
      return [];
    }
    if (freeSeatIds.length === 0) {
      return [];
    }
    let projectId: string | null = null;
    try {
      projectId = (await deps.workOrderRepo.findWorkOrderById(workOrderId))?.projectId ?? null;
    } catch {
      return freeSeatIds;
    }
    if (projectId === null) {
      return freeSeatIds;
    }
    const bar = await freeSeatsBarredFor({ profileRead: deps.profileRead, projectId, freeSeatIds });
    return bar.ok ? bar.ineligibleSeatIds : freeSeatIds;
  };
}

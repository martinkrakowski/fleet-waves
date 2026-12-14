/**
 * The free-seat eligibility lines of `doctor` (CB17). Seats with `costClass: "free"` see public
 * repositories only, so a project whose profile does not allow free seats cannot run on an
 * implementer or fix chain made only of free seats: no seat of that chain is eligible for it.
 * Pure: the caller supplies the installation model and the registered profiles.
 */

import type { FleetInstallationModel } from '@fleet/installation';

import type { DoctorLine } from './types.js';

/** The profile facts the check reads. */
export interface FreeSeatProjectProfile {
  readonly projectId: string;
  readonly status: 'active' | 'retired';
  /** Absent reads as false: the profile never opted in. */
  readonly allowFreeSeats?: boolean;
}

const CHECK_NAME = 'free-seat-eligibility';

/** The chain roles that run implementer work. A role with no chain falls back as the planner does. */
function implementerChainsOf(model: FleetInstallationModel): readonly (readonly string[])[] {
  const implementer = (model.chains?.implementer ?? []).map((step) => step.seatId);
  const fix = (model.chains?.fix ?? []).map((step) => step.seatId);
  return [implementer, fix.length > 0 ? fix : implementer].filter((chain) => chain.length > 0);
}

/**
 * One line per active project whose profile does not allow free seats: FAIL when an implementer or
 * fix chain holds only free seats (nothing is eligible for it), PASS otherwise. A project that allows
 * free seats has nothing to warn about and gets no line.
 */
export function freeSeatProjectLines(
  model: FleetInstallationModel,
  profiles: readonly FreeSeatProjectProfile[],
): DoctorLine[] {
  const costClassOf = new Map((model.seats ?? []).map((seat) => [seat.id, seat.costClass] as const));
  const allFree = (chain: readonly string[]): boolean => chain.every((id) => costClassOf.get(id) === 'free');
  const chains = implementerChainsOf(model);
  const lines: DoctorLine[] = [];
  for (const profile of profiles) {
    if (profile.status !== 'active' || profile.allowFreeSeats === true) {
      continue;
    }
    const blocked = chains.some(allFree);
    lines.push({
      scope: 'seat',
      subject: profile.projectId,
      check: CHECK_NAME,
      status: blocked ? 'FAIL' : 'PASS',
      detail: blocked
        ? 'warning: allowFreeSeats is not true and an implementer or fix chain holds only free seats, so no seat is eligible; add a paid or plan-quota seat or set allowFreeSeats for a public project'
        : 'allowFreeSeats is not true and every implementer and fix chain keeps a non-free seat',
    });
  }
  return lines;
}
